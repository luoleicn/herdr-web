// 较大的 JSON 响应在工作站上压缩后再进隧道，减少手机和公网服务器的流量。图片等已压缩的内容和 WebSocket 不经过这里。
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const gzipAsync = promisify(gzip);
// 更小的响应一个网络包就能装下，压缩省不了时间。
const MIN_BYTES = 1024;

function acceptsGzip(header: string | string[] | undefined): boolean {
  return String(header ?? '').split(',').some((part) => {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    return name === 'gzip' && !params.some((p) => /^q=0(\.0*)?$/.test(p));
  });
}

export function applyCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string' || Buffer.byteLength(payload) < MIN_BYTES) return payload;
    if (!String(reply.getHeader('content-type') ?? '').startsWith('application/json')) return payload;
    reply.header('vary', 'accept-encoding');
    if (!acceptsGzip(req.headers['accept-encoding'])) return payload;
    const compressed = await gzipAsync(payload);
    reply.header('content-encoding', 'gzip').removeHeader('content-length');
    return compressed;
  });
}
