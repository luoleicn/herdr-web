import { readdir, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import type { TranscriptRef } from '../agents/locate.js';
import type { Config } from '../config.js';
import type { RawAgent } from '../herdr/types.js';
import { insideDirectory, openTranscript } from './file.js';
import { attachmentLocator, imageLocator, imageMime, imageSource, MAX_IMAGE_RECORD_BYTES, MAX_INLINE_BYTES } from './images.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 32 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

type Raster = { mime: string; width: number; height: number };
type Attachment = { mime: string; size: number } & ({ bytes: Buffer } | { file: FileHandle });

function jpegSize(data: Buffer): Raster | null {
  for (let offset = 2; offset + 8 < data.length;) {
    if (data[offset++] !== 0xff) return null;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda || offset + 2 > data.length) return null;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      return { mime: 'image/jpeg', width: data.readUInt16BE(offset + 5), height: data.readUInt16BE(offset + 3) };
    }
    offset += length;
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
  return mimeWithinBudget(data, undefined);
}

function mimeWithinBudget(data: Buffer, expected: string | null | undefined): string | null {
  const image = raster(data);
  return image && (!expected || expected === image.mime) && image.width > 0 && image.height > 0 &&
    image.width * image.height <= MAX_PIXELS ? image.mime : null;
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

async function allowedRoots(config: Config, raw: RawAgent, ref: Extract<TranscriptRef, { path: string }>): Promise<string[]> {
  const roots = (await Promise.all(config.paths.imageRoots.map((root) => realpath(root).catch(() => null))))
    .filter((root): root is string => root !== null && root !== parse(root).root);
  if (isAbsolute(raw.cwd)) {
    const cwd = await realpath(raw.cwd).catch(() => null);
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

export async function openImage(
  config: Config, raw: RawAgent, ref: Extract<TranscriptRef, { path: string }>, id: string,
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
    const mime = bytes.length <= MAX_INLINE_BYTES ? mimeWithinBudget(bytes, source.mime) : null;
    return mime ? { bytes, mime, size: bytes.length } : null;
  }
  if (!isAbsolute(source.path) && !isAbsolute(raw.cwd)) return null;
  const path = await realpath(resolve(raw.cwd, source.path)).catch(() => null);
  if (!path) return null;
  const root = (await allowedRoots(config, raw, ref)).find((allowed) => insideDirectory(allowed, path));
  if (!root) return null;
  return openImageFile(path, root, imageMime(source.path));
}

/** 手机发来的附件图片：只从上传目录里网关自己建的随机子目录读，其中只有一个文件。 */
async function openUpload(uploadRoot: string, dir: string): Promise<Attachment | null> {
  const root = await realpath(uploadRoot).catch(() => null);
  if (!root) return null;
  const folder = join(root, dir);
  const names = await readdir(folder).catch(() => null);
  if (names?.length !== 1) return null;
  const path = await realpath(join(folder, names[0]!)).catch(() => null);
  if (!path || dirname(path) !== folder) return null;
  return openImageFile(path, root, imageMime(path));
}

async function openImageFile(path: string, root: string, expected: string | null): Promise<Attachment | null> {
  const image = await openTranscript({ path, root });
  let keepOpen = false;
  try {
    if (image.size > MAX_FILE_BYTES || image.size < 16) return null;
    const header = Buffer.allocUnsafe(Math.min(HEADER_BYTES, image.size));
    const { bytesRead } = await image.file.read(header, 0, header.length, 0);
    const mime = mimeWithinBudget(header.subarray(0, bytesRead), expected);
    if (!mime) return null;
    keepOpen = true;
    return { file: image.file, mime, size: image.size };
  } finally {
    if (!keepOpen) await image.file.close();
  }
}
