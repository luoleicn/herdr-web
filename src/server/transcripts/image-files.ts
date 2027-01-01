import { createHash } from 'node:crypto';
import { UploadExpired, uploadFile } from '../uploads/files.js';
import { realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import type { TranscriptRef } from '../agents/locate.js';
import type { Config } from '../config.js';
import type { RawAgent } from '../herdr/types.js';
import { insideDirectory, openTranscript } from './file.js';
import { attachmentLocator, imageLocator, imageMime, imagePath, imageSource, MAX_IMAGE_RECORD_BYTES, MAX_INLINE_BYTES } from './images.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 32 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;
const MAX_JPEG_SEGMENTS = 128;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

export type Raster = { mime: string; width: number; height: number };
export type Attachment = { mime: string; size: number; width: number; height: number; cacheKey: string }
  & ({ bytes: Buffer } | { file: FileHandle });

function jpegSize(data: Buffer): Raster | null {
  for (let offset = 2; offset + 2 <= data.length;) {
    if (data[offset++] !== 0xff) return null;
    while (offset < data.length && data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined || marker === 0x00 || marker === 0xd8 || marker === 0xd9 || marker === 0xda) return null;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > data.length) return null;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      return { mime: 'image/jpeg', width: data.readUInt16BE(offset + 5), height: data.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  return null;
}

async function jpegSizeFromFile(file: FileHandle, size: number): Promise<Raster | null> {
  const probe = Buffer.allocUnsafe(16);
  let offset = 2;
  for (let seg = 0; seg < MAX_JPEG_SEGMENTS && offset + 4 <= size; seg++) {
    const { bytesRead } = await file.read(probe, 0, Math.min(probe.length, size - offset), offset);
    if (bytesRead < 2 || probe[0] !== 0xff) return null;
    let i = 1;
    while (i < bytesRead && probe[i] === 0xff) i++;
    if (i >= bytesRead) return null;
    const marker = probe[i++]!;
    if (marker === 0x00 || marker === 0xd8 || marker === 0xd9 || marker === 0xda) return null;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += i;
      continue;
    }
    const lenOffset = offset + i;
    if (lenOffset + 2 > size) return null;
    let lenBuf = probe.subarray(i, bytesRead);
    if (lenBuf.length < 2) {
      const r = await file.read(probe, 0, Math.min(probe.length, size - lenOffset), lenOffset);
      if (r.bytesRead < 2) return null;
      lenBuf = probe.subarray(0, r.bytesRead);
    }
    const length = lenBuf.readUInt16BE(0);
    if (length < 2 || lenOffset + length > size) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      let sof = lenBuf;
      if (sof.length < 7) {
        const r = await file.read(probe, 0, 7, lenOffset);
        if (r.bytesRead < 7) return null;
        sof = probe.subarray(0, 7);
      }
      return { mime: 'image/jpeg', width: sof.readUInt16BE(5), height: sof.readUInt16BE(3) };
    }
    offset = lenOffset + length;
  }
  return null;
}

function raster(data: Buffer): Raster | null {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      data.readUInt32BE(8) === 13 && data.toString('latin1', 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) return jpegSize(data);
  if (data.length < 25 || data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WEBP') return null;
  const mime = 'image/webp';
  const chunk = data.toString('latin1', 12, 16);
  if (chunk === 'VP8X' && data.length >= 30) {
    return { mime, width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
  }
  if (chunk === 'VP8L' && data[20] === 0x2f) {
    const flags = data.readUInt32LE(21);
    return { mime, width: (flags & 0x3fff) + 1, height: ((flags >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ' && data.length >= 30 && data.readUIntBE(23, 3) === 0x9d012a) {
    return { mime, width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** 文件头是 PNG、JPEG 或 WebP，且像素数在上限内时返回它的类型。 */
export function imageMimeOf(data: Buffer): string | null {
  return rasterWithinBudget(raster(data), undefined)?.mime ?? null;
}

function rasterWithinBudget(image: Raster | null, expected?: string | null): Raster | null {
  return image && (!expected || expected === image.mime) && image.width > 0 && image.height > 0 &&
    image.width * image.height <= MAX_PIXELS ? image : null;
}

/** 从已打开的图片文件里核对文件头和像素上限；支持超过 64 KiB 元数据头的 JPEG。 */
async function imageRasterOfFile(file: FileHandle, size: number, expected?: string | null): Promise<Raster | null> {
  if (size < 16 || size > MAX_FILE_BYTES) return null;
  const head = Buffer.allocUnsafe(Math.min(HEADER_BYTES, size));
  const { bytesRead } = await file.read(head, 0, head.length, 0);
  const slice = head.subarray(0, bytesRead);
  const quick = raster(slice);
  if (quick) return rasterWithinBudget(quick, expected);
  if (size > bytesRead && bytesRead >= 2 && slice[0] === 0xff && slice[1] === 0xd8) {
    return rasterWithinBudget(await jpegSizeFromFile(file, size), expected);
  }
  return null;
}

export async function imageMimeOfFile(file: FileHandle, size: number, expected?: string | null): Promise<string | null> {
  return (await imageRasterOfFile(file, size, expected))?.mime ?? null;
}

async function readRecord(file: FileHandle, offset: number, size: number): Promise<unknown> {
  if (offset >= size) return null;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  if (offset > 0) {
    const prior = await file.read(buffer, 0, 1, offset - 1);
    if (prior.bytesRead !== 1 || buffer[0] !== 0x0a) return null;
  }
  const chunks: Buffer[] = [];
  const end = Math.min(offset + MAX_IMAGE_RECORD_BYTES, size);
  for (let pos = offset; pos < end;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - pos), pos);
    if (bytesRead === 0) return null;
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline >= 0) {
      try { return JSON.parse(Buffer.concat([...chunks, buffer.subarray(0, newline)]).toString('utf8')); }
      catch { return null; }
    }
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    pos += bytesRead;
  }
  return null;
}

type FileRef = Extract<TranscriptRef, { path: string }>;

async function allowedRoots(config: Config, agentCwd: string, ref: FileRef): Promise<string[]> {
  const roots = (await Promise.all(config.paths.imageRoots.map((root) => realpath(root).catch(() => null))))
    .filter((root): root is string => root !== null && root !== parse(root).root);
  if (isAbsolute(agentCwd)) {
    const cwd = await realpath(agentCwd).catch(() => null);
    const home = await realpath(homedir()).catch(() => homedir());
    const temp = await realpath(tmpdir()).catch(() => tmpdir());
    // An agent started from a home directory or a filesystem root gets no implicit broad grant.
    if (cwd && cwd !== parse(cwd).root && cwd !== home && cwd !== temp && cwd !== '/var/tmp' && !insideDirectory(cwd, home)) roots.push(cwd);
  }
  if (ref.format === 'agy') roots.push(ref.root);
  if (ref.format === 'codex') {
    // 线程 ID 来自窗格标题和状态库；Hook 上报可能落错窗格，续写文件名末尾也不是线程 ID
    const thread = ref.threadId ?? '';
    if (thread.length === 36 && UUID.test(thread)) {
      const configured = join(dirname(config.paths.codexSessions), 'generated_images');
      const generated = await realpath(configured).catch(() => null);
      // Recognise the current thread's generated output directory, keeping it scoped to that thread.
      if (generated) {
        const threadRoot = join(generated, thread);
        if (await realpath(threadRoot).catch(() => null) === threadRoot) roots.push(threadRoot);
      }
    }
  }
  return roots;
}

/** 引用的图片在哪里；文件不存在或不在允许读取的目录里时为 null。 */
async function locateImage(cwd: string, source: string, roots: () => Promise<string[]>): Promise<{ path: string; root: string } | null> {
  if (!isAbsolute(source) && !isAbsolute(cwd)) return null;
  const path = await realpath(resolve(cwd, source)).catch(() => null);
  if (!path) return null;
  const root = (await roots()).find((allowed) => insideDirectory(allowed, path));
  return root ? { path, root } : null;
}

/**
 * 命令输出里的图片路径可能只是文字（例如查看 README 或测试代码），取不到的就不当图片显示。
 * 回复正文里的图片是 agent 特意给的，取不到也留着，手机上会提示打不开。
 */
export async function dropMissingToolImages(config: Config, cwd: string, ref: FileRef, items: ChatItem[]): Promise<ChatItem[]> {
  let found: Promise<string[]> | undefined;
  const roots = () => found ??= allowedRoots(config, cwd, ref);
  return Promise.all(items.map(async (item) => {
    if (item.kind !== 'tool' || !item.images?.some((image) => imagePath(image) !== undefined)) return item;
    const { images, ...rest } = item;
    const usable = await Promise.all(images.map(async (image) => {
      const path = imagePath(image);
      return path === undefined || await locateImage(cwd, path, roots) !== null;
    }));
    const kept = images.filter((_, i) => usable[i]);
    return kept.length ? { ...rest, images: kept } : rest;
  }));
}

export async function openImage(
  config: Config, raw: RawAgent, ref: FileRef, id: string,
): Promise<Attachment | null> {
  const transcript = await openTranscript(ref);
  let source;
  try {
    const scope = { paneId: raw.pane_id, cwd: raw.cwd, format: ref.format, transcriptId: transcript.transcriptId };
    const upload = attachmentLocator(scope, id);
    if (upload) source = { kind: 'upload' as const, dir: upload };
    const locator = upload ? null : imageLocator(scope, id);
    if (locator) {
      const record = await readRecord(transcript.file, locator.offset, transcript.size);
      source = imageSource(ref.format, record, locator.index, locator.key);
    }
  } finally {
    await transcript.file.close();
  }
  if (!source) return null;
  if (source.kind === 'upload') return openUpload(config.paths.uploadDir, source.dir);
  if (source.kind === 'inline') {
    const bytes = Buffer.from(source.data, 'base64');
    const info = bytes.length <= MAX_INLINE_BYTES ? rasterWithinBudget(raster(bytes), source.mime) : null;
    if (!info) return null;
    const cacheKey = `inline:${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`;
    return { bytes, mime: info.mime, size: bytes.length, width: info.width, height: info.height, cacheKey };
  }
  const at = await locateImage(raw.cwd, source.path, () => allowedRoots(config, raw.cwd, ref));
  return at && openImageFile(at.path, at.root, imageMime(source.path));
}

/** 手机发来的附件图片：只从上传目录里网关自己建的随机子目录读，其中只有一个文件。 */
async function openUpload(uploadRoot: string, dir: string): Promise<Attachment | null> {
  const root = await realpath(uploadRoot).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw new UploadExpired();
    throw err;
  });
  const path = await uploadFile(root, dir);
  if (!path || await realpath(path) !== path) return null;
  return openImageFile(path, root, imageMime(path));
}

async function openImageFile(path: string, root: string, expected: string | null): Promise<Attachment | null> {
  const image = await openTranscript({ path, root });
  let keepOpen = false;
  try {
    const info = await imageRasterOfFile(image.file, image.size, expected);
    if (!info) return null;
    keepOpen = true;
    const cacheKey = `file:${image.transcriptId}:${image.mtimeMs}:${image.size}`;
    return { file: image.file, mime: info.mime, size: image.size, width: info.width, height: info.height, cacheKey };
  } finally {
    if (!keepOpen) await image.file.close();
  }
}
