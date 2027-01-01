// 对话内联图片缩略图：在工作站（或远程助手）侧把大图缩成小体积 WebP，
// 降低公网隧道流量并避免大图直接显示不出；小图原样直出，解码并发和内存缓存均有严格上限。
import { limitConcurrency } from '../http/errors.js';

/** 不大于这个体积的图片直接发原图，不做额外解码压缩。 */
export const PREVIEW_ORIGINAL_BYTES = 256 * 1024;
/** 无法生成缩略图（超像素上限或解码失败）时，原图超过此体积则回 413，由手机点「打开原图」。 */
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
/** 缩略图长边上限（手机预览框宽 ≤ 480px，960px 兼顾 2x–3x 清晰度与体积）。 */
export const MAX_THUMB_EDGE = 960;
/** 参与缩放的像素上限（覆盖到 5K 截图，限制单次解码内存峰值）。 */
export const MAX_THUMB_PIXELS = 16 * 1024 * 1024;
const THUMB_QUALITY = 80;
const CACHE_MAX_ENTRIES = 64;
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
const DECODE_CONCURRENCY = 2;
const DECODE_QUEUE_MAX = 32;

export interface Thumbnail {
  bytes: Buffer;
  mime: string;
}

export interface ThumbMeta {
  mime: string;
  size: number;
  width: number;
  height: number;
}

export type ThumbEncoder = (input: Buffer, meta: ThumbMeta) => Promise<Thumbnail | null>;

/** 等比缩放后的目标尺寸；已经不超过 maxEdge 时保持原尺寸。 */
export function thumbDimensions(width: number, height: number, maxEdge = MAX_THUMB_EDGE): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 是否应该尝试生成缩略图：超过直出阈值且像素数在内存预算内。 */
export function shouldThumbnail(meta: ThumbMeta): boolean {
  return meta.size > PREVIEW_ORIGINAL_BYTES && meta.width * meta.height <= MAX_THUMB_PIXELS;
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

type DecodedImage = { data: Uint8ClampedArray; width: number; height: number; colorSpace: 'srgb' };

async function decodeImage(input: Buffer, mime: string): Promise<DecodedImage | null> {
  const ab = toArrayBuffer(input);
  if (mime === 'image/png') {
    const { decode } = await import('@jsquash/png');
    return await decode(ab) as DecodedImage;
  }
  if (mime === 'image/jpeg') {
    const { decode } = await import('@jsquash/jpeg');
    // 手机拍的照片常靠旋转标记摆正，缩略图里不带这个标记，所以解码时先转好
    return await decode(ab, { preserveOrientation: true }) as DecodedImage;
  }
  if (mime === 'image/webp') {
    const { decode } = await import('@jsquash/webp');
    return await decode(ab) as DecodedImage;
  }
  return null;
}

/** 默认的纯 WASM 缩略图编码器：解码 PNG/JPEG/WebP，必要时缩放到 960px，输出 WebP。 */
export async function encodeThumbnail(input: Buffer, meta: ThumbMeta): Promise<Thumbnail | null> {
  if (!shouldThumbnail(meta)) return null;
  try {
    const decoded = await decodeImage(input, meta.mime);
    if (!decoded || decoded.width < 1 || decoded.height < 1 || decoded.width * decoded.height > MAX_THUMB_PIXELS) {
      return null;
    }
    const target = thumbDimensions(decoded.width, decoded.height);
    let image: DecodedImage = decoded;
    if (target.width !== decoded.width || target.height !== decoded.height) {
      const { default: resize } = await import('@jsquash/resize');
      image = await resize(decoded as Parameters<typeof resize>[0], {
        width: target.width,
        height: target.height,
        method: 'triangle',
      }) as DecodedImage;
    }
    const { encode } = await import('@jsquash/webp');
    const encoded = Buffer.from(await encode(image as Parameters<typeof encode>[0], { quality: THUMB_QUALITY }));
    if (encoded.length === 0 || encoded.length > MAX_PREVIEW_BYTES) return null;
    // 压缩后反而比原图更大且原图本身未超预览上限时，直接用原图
    if (encoded.length >= meta.size && meta.size <= MAX_PREVIEW_BYTES) return null;
    return { bytes: encoded, mime: 'image/webp' };
  } catch {
    return null;
  }
}

export interface ThumbnailCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  encode?: ThumbEncoder;
}

/** 有数量与总字节上限的缩略图 LRU 缓存；相同 key 并发请求自动合并，解码受并发上限保护。 */
export class ThumbnailCache {
  private readonly entries = new Map<string, Thumbnail>();
  private readonly inflight = new Map<string, Promise<Thumbnail | null>>();
  private readonly limitDecode = limitConcurrency(DECODE_CONCURRENCY, 'image_thumb', DECODE_QUEUE_MAX);
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly encode: ThumbEncoder;
  private totalBytes = 0;

  constructor(opts: ThumbnailCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? CACHE_MAX_ENTRIES;
    this.maxBytes = opts.maxBytes ?? CACHE_MAX_BYTES;
    this.encode = opts.encode ?? encodeThumbnail;
  }

  get(key: string): Thumbnail | null {
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  private set(key: string, thumb: Thumbnail): void {
    if (thumb.bytes.length > this.maxBytes) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes.length;
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries || this.totalBytes + thumb.bytes.length > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const dropped = this.entries.get(oldest)!;
      this.entries.delete(oldest);
      this.totalBytes -= dropped.bytes.length;
    }
    this.entries.set(key, thumb);
    this.totalBytes += thumb.bytes.length;
  }

  async getOrCreate(key: string, load: () => Promise<Buffer>, meta: ThumbMeta): Promise<Thumbnail | null> {
    const hit = this.get(key);
    if (hit) return hit;
    const running = this.inflight.get(key);
    if (running) return running;
    const work = this.limitDecode(async () => {
      try {
        const input = await load();
        const thumb = await this.encode(input, meta);
        if (thumb) this.set(key, thumb);
        return thumb;
      } catch {
        return null;
      }
    }).catch(() => null).finally(() => {
      if (this.inflight.get(key) === work) this.inflight.delete(key);
    });
    this.inflight.set(key, work);
    return work;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}
