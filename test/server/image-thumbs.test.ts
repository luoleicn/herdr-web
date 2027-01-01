import { describe, it, expect } from 'vitest';
import { encode as encodePng } from '@jsquash/png';
import { encode as encodeJpeg } from '@jsquash/jpeg';
import { encode as encodeWebp, decode as decodeWebp } from '@jsquash/webp';
import {
  MAX_THUMB_EDGE,
  MAX_THUMB_PIXELS,
  PREVIEW_ORIGINAL_BYTES,
  ThumbnailCache,
  encodeThumbnail,
  shouldThumbnail,
  thumbDimensions,
} from '../../src/server/transcripts/image-thumbs.js';
import { limitConcurrency } from '../../src/server/http/errors.js';

function syntheticImage(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      // 伪随机高频纹理，确保压缩前体积明显大于 256 KiB
      data[i] = (x * 7 + y * 13) & 0xff;
      data[i + 1] = (x * 19 + y * 5) & 0xff;
      data[i + 2] = ((x ^ y) * 11) & 0xff;
      data[i + 3] = x < 40 ? 128 : 255;
    }
  }
  return { data, width, height, colorSpace: 'srgb' as const };
}

describe('image thumbnails', () => {
  it('scales dimensions proportionally to fit within the max edge', () => {
    expect(thumbDimensions(400, 300)).toEqual({ width: 400, height: 300 });
    expect(thumbDimensions(960, 640)).toEqual({ width: 960, height: 640 });
    expect(thumbDimensions(1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(thumbDimensions(1080, 1920)).toEqual({ width: 540, height: 960 });
  });

  it('skips thumbnailing for small images and images over the pixel budget', () => {
    expect(shouldThumbnail({ mime: 'image/png', size: PREVIEW_ORIGINAL_BYTES, width: 1200, height: 900 })).toBe(false);
    expect(shouldThumbnail({ mime: 'image/png', size: PREVIEW_ORIGINAL_BYTES + 1, width: 1200, height: 900 })).toBe(true);
    expect(shouldThumbnail({ mime: 'image/png', size: 3 * 1024 * 1024, width: 5000, height: 4000 })).toBe(false);
    expect(5000 * 4000).toBeGreaterThan(MAX_THUMB_PIXELS);
  });

  it('resizes large PNG, JPEG, and WebP images into bounded WebP thumbnails', async () => {
    const raw = syntheticImage(1400, 1000);
    const png = Buffer.from(await encodePng(raw as Parameters<typeof encodePng>[0]));
    const jpeg = Buffer.from(await encodeJpeg(raw as Parameters<typeof encodeJpeg>[0], { quality: 98 }));
    const webp = Buffer.from(await encodeWebp(raw as Parameters<typeof encodeWebp>[0], { quality: 98 }));
    expect(png.length).toBeGreaterThan(PREVIEW_ORIGINAL_BYTES);

    for (const [mime, input] of [
      ['image/png', png],
      ['image/jpeg', jpeg],
      ['image/webp', webp],
    ] as const) {
      // 若高画质测试图本身偏小，用超阈值 size 模拟真实大图
      const effectiveSize = Math.max(input.length, PREVIEW_ORIGINAL_BYTES + 1);
      const thumb = await encodeThumbnail(input, { mime, size: effectiveSize, width: raw.width, height: raw.height });
      expect(thumb).not.toBeNull();
      expect(thumb!.mime).toBe('image/webp');
      expect(thumb!.bytes.length).toBeLessThan(effectiveSize);
      const decoded = await decodeWebp(thumb!.bytes.buffer.slice(thumb!.bytes.byteOffset, thumb!.bytes.byteOffset + thumb!.bytes.byteLength));
      expect(Math.max(decoded.width, decoded.height)).toBeLessThanOrEqual(MAX_THUMB_EDGE);
      expect(decoded.width).toBe(960);
      expect(decoded.height).toBe(686);
    }
  });

  it('turns photos upright, since the thumbnail carries no orientation tag', async () => {
    const jpeg = Buffer.from(await encodeJpeg(syntheticImage(1400, 1000) as Parameters<typeof encodeJpeg>[0], { quality: 98 }));
    // 在文件头后面插入一段 EXIF，只有一项：Orientation = 6（显示时顺时针转 90 度）
    const exif = Buffer.from('ffe1002245786966' + '0000' + '4d4d002a00000008' + '0001' + '011200030000000100060000' + '00000000', 'hex');
    const photo = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
    const thumb = await encodeThumbnail(photo, { mime: 'image/jpeg', size: photo.length, width: 1400, height: 1000 });
    const decoded = await decodeWebp(new Uint8Array(thumb!.bytes).buffer);
    expect([decoded.width, decoded.height]).toEqual([686, 960]);
  });

  it('returns null cleanly when decoding fails', async () => {
    const bad = Buffer.alloc(PREVIEW_ORIGINAL_BYTES + 100, 0xaa);
    const thumb = await encodeThumbnail(bad, { mime: 'image/png', size: bad.length, width: 100, height: 100 });
    expect(thumb).toBeNull();
  });

  it('deduplicates concurrent builds and evicts LRU entries within entry and byte caps', async () => {
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const cache = new ThumbnailCache({
      maxEntries: 2,
      maxBytes: 12,
      encode: async (buf) => {
        await gate;
        return { bytes: buf, mime: 'image/webp' };
      },
    });
    const meta = { mime: 'image/png', size: PREVIEW_ORIGINAL_BYTES + 1, width: 100, height: 100 };
    const p1 = cache.getOrCreate('k1', async () => { loads++; return Buffer.alloc(6, 1); }, meta);
    const p2 = cache.getOrCreate('k1', async () => { loads++; return Buffer.alloc(6, 1); }, meta);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(loads).toBe(1);
    expect(r1?.bytes.equals(Buffer.alloc(6, 1))).toBe(true);
    expect(r2).toBe(r1);
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(6);

    // 命中缓存不再触发 load
    expect(await cache.getOrCreate('k1', async () => { loads++; return Buffer.alloc(6, 9); }, meta)).toBe(r1);
    expect(loads).toBe(1);

    // 再放入 k2（共 12B）和 k3（6B），触发 LRU 淘汰最久未用的 k1
    await cache.getOrCreate('k2', async () => Buffer.alloc(6, 2), meta);
    expect(cache.get('k1')).not.toBeNull(); // 访问 k1，使 k2 变成最旧
    await cache.getOrCreate('k3', async () => Buffer.alloc(6, 3), meta);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(12);
    expect(cache.get('k2')).toBeNull();
    expect(cache.get('k1')).not.toBeNull();
    expect(cache.get('k3')).not.toBeNull();
  });
});

describe('queued concurrency limiter', () => {
  it('queues requests up to maxQueue, rejects overflow with 503, and drops aborted waiters', async () => {
    const limit = limitConcurrency(2, 'image', 3);
    const gates: Array<() => void> = [];
    const start = (id: string, signal?: AbortSignal) => limit(() => new Promise<string>((resolve) => {
      gates.push(() => resolve(id));
    }), signal);

    const a = start('a');
    const b = start('b');
    const c = start('c');
    const abortD = new AbortController();
    const d = start('d', abortD.signal);
    const e = start('e');
    // 2 个运行中 + 3 个排队已满，第 6 个立刻 503
    await expect(start('f')).rejects.toMatchObject({ code: 'image_busy', status: 503 });

    // 排队中的 d 断开后立刻出队，腾出排队名额给 g
    abortD.abort();
    await expect(d).rejects.toMatchObject({ code: 'image_aborted', status: 499 });
    const g = start('g');

    // 依次释放运行中的槽位，其余排队请求全部顺利完成
    while (gates.length < 2) await new Promise((r) => setTimeout(r, 1));
    gates.shift()!();
    gates.shift()!();
    await expect(a).resolves.toBe('a');
    await expect(b).resolves.toBe('b');

    while (gates.length < 2) await new Promise((r) => setTimeout(r, 1));
    gates.shift()!();
    gates.shift()!();
    await expect(c).resolves.toBe('c');
    await expect(e).resolves.toBe('e');

    while (gates.length < 1) await new Promise((r) => setTimeout(r, 1));
    gates.shift()!();
    await expect(g).resolves.toBe('g');
  });
});
