import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCookie from '@fastify/cookie';
import type { Config } from '../config.js';
import { applyCompression } from './compress.js';
import { applySecurity } from './security.js';
import { errorLog, type ErrorLog } from '../errlog.js';

export interface BuildAppOptions {
  config: Config;
  /** 网页文件所在目录；远程机器上的助手进程只处理接口请求，不需要。 */
  staticDir?: string;
  plugins?: FastifyPluginAsync[];
  readiness?: () => Promise<boolean>;
  errorLog?: ErrorLog;
}

/** 公网 nginx 留着空闲连接重复使用（nginx-site-http.conf.tmpl），省去在隧道里重新建立的一个来回。看一会儿再点也要能用上。 */
const KEEP_ALIVE_MS = 10 * 60_000;

/**
 * 地址里一段参数的长度上限。图片编号带着它在对话记录里的位置，记录超过 100 MB 就有 101 个字符，
 * 按格式最长 108；框架默认只许 100，超出的直接回 414。
 */
const MAX_PARAM_LENGTH = 128;

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = opts;
  const base = config.basePath;
  const app = Fastify({
    logger: false, trustProxy: false, bodyLimit: 64 * 1024, keepAliveTimeout: KEEP_ALIVE_MS,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
  });

  applySecurity(app, config);
  applyCompression(app);
  // 各路由没接住的错误：手机只拿到错误类别，内部消息不外传；意外错误记进日志
  const log = opts.errorLog ?? errorLog;
  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: 'bad_request' });
    log.report(`${req.method} ${req.routeOptions.url ?? 'unknown route'}`, err);
    return reply.code(500).send({ error: 'internal' });
  });
  await app.register(fastifyCookie);
  // 实时消息在工作站上压缩，浏览器不支持时自动不压缩。压缩器沿用同一连接里前面的内容：
  // 终端画面每秒整屏重发，实际只传变化的部分。maxPayload 按解压后的大小算。
  await app.register(fastifyWebsocket, { options: { maxPayload: 4096, perMessageDeflate: true } });

  app.get(base, async (_req, reply) => reply.code(301).redirect(`${base}/`));
  app.get(`${base}/healthz`, async () => ({ ok: true }));
  app.get(`${base}/readyz`, async (_req, reply) => {
    const ok = await opts.readiness?.().catch(() => false) ?? false;
    return reply.header('cache-control', 'no-store').code(ok ? 200 : 503).send({ ok });
  });

  for (const plugin of opts.plugins ?? []) {
    await app.register(plugin, { prefix: base });
  }

  if (opts.staticDir !== undefined) await app.register(fastifyStatic, {
    root: opts.staticDir, prefix: base + '/', index: ['index.html'], preCompressed: true,
    setHeaders(reply, path) {
      if (/\/assets\/[^/]+-[\w-]{8,}\.(?:js|css|svg|png)(?:\.gz)?$/.test(path)) {
        reply.header('cache-control', 'public, max-age=31536000, immutable');
      } else {
        reply.header('cache-control', 'no-cache');
      }
    },
  });
  return app;
}
