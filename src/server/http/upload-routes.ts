// 手机上传图片和文件。登录、同源和大小在收到请求头时就检查，数据随后边收边写到工作站磁盘。
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type { AuditLog } from '../audit.js';
import type { Config } from '../config.js';
import { UPLOAD_LIMITS, UploadError, type UploadKind, type UploadStore } from '../uploads/store.js';
import { requireSameOrigin, requireSession, type SessionDeps } from './guard.js';
import type { MachineFleet } from '../machines/fleet.js';
import { machineProxy } from '../machines/proxy.js';

const MAX_ACTIVE = 2;
const NAME_MAX = 400;
// 文件名放在请求头里（URL 编码）：nginx 的访问日志和错误日志只记请求行，不记请求头
const NAME_HEADER = 'x-herdr-upload-name';

function uploadName(req: FastifyRequest): string | null {
  const raw = req.headers[NAME_HEADER];
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > NAME_MAX * 9) return null;
  try {
    const name = decodeURIComponent(raw);
    return name.length > 0 && name.length <= NAME_MAX ? name : null;
  } catch {
    return null;
  }
}

export interface UploadDeps extends SessionDeps {
  config: Config;
  audit: AuditLog;
  uploads: UploadStore;
  /** 远程机器；没有配置时省略。 */
  machines?: MachineFleet;
}

type UploadRequest = FastifyRequest<{ Querystring: { kind?: string; name?: string } }>;

const isStream = (v: unknown): v is Readable => typeof (v as Readable | null)?.pipe === 'function';

export function uploadRoutes(d: UploadDeps): FastifyPluginAsync {
  return async (app) => {
    // 请求体不读进内存：移除内置缓冲解析器，只把 octet-stream 数据流原样交给处理函数
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    const session = requireSession(d);
    const origin = requireSameOrigin(d.config);
    let active = 0;
    const holding = new WeakSet<FastifyRequest>();
    const release = (req: FastifyRequest) => {
      if (holding.delete(req)) active--;
    };

    async function guard(req: UploadRequest, reply: FastifyReply) {
      // 拒绝时关闭连接：剩下的数据不再经过公网服务器传过来
      reply.header('connection', 'close');
      await session(req, reply);
      if (reply.sent) return reply;
      await origin(req, reply);
      if (reply.sent) return reply;
      const { kind } = req.query;
      // 不接受 URL 里的文件名，免得它进到服务器日志
      if ((kind !== 'image' && kind !== 'file') || req.query.name !== undefined || uploadName(req) === null) {
        return reply.code(400).send({ error: 'bad_request' });
      }
      const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      if (contentType !== 'application/octet-stream') return reply.code(415).send({ error: 'unsupported_media_type' });
      const length = req.headers['content-length'];
      if (typeof length !== 'string' || !/^\d{1,12}$/.test(length)) return reply.code(411).send({ error: 'length_required' });
      const size = Number(length);
      if (size < 1 || size > UPLOAD_LIMITS[kind]) return reply.code(413).send({ error: 'too_large' });
      if (active >= MAX_ACTIVE) return reply.code(503).send({ error: 'upload_busy' });
      active++;
      holding.add(req);
      reply.removeHeader('connection');
    }

    // 发给远程机器上 agent 的附件要存在那台机器上：登录和大小检查通过后转过去
    app.addHook('preHandler', machineProxy(d));

    app.post<{ Querystring: { kind?: string; name?: string } }>('/api/uploads', {
      onRequest: guard,
      onResponse: async (req) => release(req),
      onRequestAbort: async (req) => release(req),
    }, async (req, reply) => {
      const kind = req.query.kind as UploadKind;
      const size = Number(req.headers['content-length']);
      const deviceId = req.deviceId ?? null;
      if (!isStream(req.body)) return reply.header('connection', 'close').code(415).send({ error: 'unsupported_media_type' });
      try {
        const saved = await d.uploads.save(req.body, { name: uploadName(req)!, kind, size, deviceId: deviceId! });
        d.audit.write({ deviceId, action: 'upload', kind, size, outcome: 'done' });
        return saved;
      } catch (err) {
        d.audit.write({ deviceId, action: 'upload', kind, size, outcome: 'failed' });
        if (err instanceof UploadError) return reply.header('connection', 'close').code(err.status).send({ error: err.code });
        throw err;
      }
    });
  };
}
