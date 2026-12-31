// 较大的 JSON 响应在工作站上压缩后再进隧道，减少手机和公网服务器的流量。图片等已压缩的内容不经过这里，WebSocket 的压缩在 app.ts 里打开。
// 浏览器支持 brotli 时用它：对话数据比 gzip 再小一成左右，耗时相当。不支持时用 gzip。
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
// 更小的响应一个网络包就能装下，压缩省不了时间。
const MIN_BYTES = 1024;
// 这一级的耗时和 gzip 的默认级别相当。再高压得更小，但每个响应都要多等。
const BROTLI_QUALITY = 5;

function accepts(header: string | string[] | undefined, encoding: string): boolean {
  return String(header ?? '').split(',').some((part) => {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    return name === encoding && !params.some((p) => /^q=0(\.0*)?$/.test(p));
  });
}

export function applyCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string') return payload;
    const size = Buffer.byteLength(payload);
    if (size < MIN_BYTES) return payload;
    if (!String(reply.getHeader('content-type') ?? '').startsWith('application/json')) return payload;
    reply.header('vary', 'accept-encoding');
    const accepted = req.headers['accept-encoding'];
    const encoding = accepts(accepted, 'br') ? 'br' : accepts(accepted, 'gzip') ? 'gzip' : null;
    if (!encoding) return payload;
    const compressed = encoding === 'br'
      ? await brotliAsync(payload, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: size } })
      : await gzipAsync(payload);
    reply.header('content-encoding', encoding).removeHeader('content-length');
    return compressed;
  });
}
