// 手机发来的图片和文件：存在工作站上的私有临时目录里，消息里只带路径。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, chmod, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { opaqueIdentity } from '../identity.js';
import { imageMimeOf } from '../transcripts/image-files.js';

export type UploadKind = 'image' | 'file';
export const UPLOAD_LIMITS: Record<UploadKind, number> = { image: 8 * 1024 * 1024, file: 20 * 1024 * 1024 };
export const MAX_ATTACHMENTS = 4;
const MAX_TOTAL = 500 * 1024 * 1024;
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const NAME_MAX = 100;
const DIR_NAME = /^[a-f0-9]{24}$/;
const ID = /^([a-f0-9]{24})\.([a-f0-9]{32})$/;
const IMAGE_EXT: Record<string, string[]> = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'] };

export class UploadError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

/** 默认上传目录：系统临时目录下、按用户区分。 */
export function defaultUploadRoot(): string {
  return join(tmpdir(), `herdr-web-${process.getuid?.() ?? 'user'}`, 'uploads');
}

/**
 * 只用来显示和保留扩展名的文件名：去掉控制字符、零宽字符和双向文本控制符（它们能让名字看起来像别的），
 * 路径分隔符换成下划线，去掉开头的点（也就排除了 . 和 ..），最多 100 个字符。
 */
export function cleanName(name: string, kind: UploadKind): string {
  let n = name.normalize('NFC')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[\\/]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  const chars = [...n];
  if (chars.length > NAME_MAX) {
    const ext = [...extname(n)].slice(0, 16);
    n = chars.slice(0, NAME_MAX - ext.length).join('') + ext.join('');
  }
  return n || (kind === 'image' ? 'image.jpg' : 'file');
}

/** 消息里的附件行，标签跟随手机界面语言。 */
export function attachmentLine(lang: 'zh' | 'en', path: string): string {
  return lang === 'en' ? `Attachment: ${path}` : `附件：${path}`;
}

/** 从用户消息里拿出指向上传目录的附件行；其余文字原样保留。 */
export function splitAttachmentLines(text: string, root: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const kept: string[] = [];
  const prefix = `${root}/`;
  for (const line of text.split('\n')) {
    const m = /^(?:附件|Attachment)\s*[:：]\s*(.+?)\s*$/.exec(line);
    const path = m?.[1];
    if (path && path.startsWith(prefix) && /^[a-f0-9]{24}\/[^/]+$/.test(path.slice(prefix.length))) paths.push(path);
    else kept.push(line);
  }
  return { text: paths.length ? kept.join('\n').trimEnd() : text, paths };
}

const ownUid = () => process.getuid?.() ?? -1;

/** 目录必须是本用户的真实目录，且其他人不能写；父目录要么也属于本用户，要么是 root 的（共享时须带粘滞位）。 */
async function assertPrivateDir(path: string): Promise<void> {
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== ownUid() || (st.mode & 0o022) !== 0) {
    throw new UploadError('upload_dir_unsafe', 500);
  }
  if ((st.mode & 0o777) !== 0o700) await chmod(path, 0o700);
  const parent = await lstat(dirname(path));
  const shared = (parent.mode & 0o022) !== 0;
  const ok = parent.isDirectory() && !parent.isSymbolicLink() &&
    ((parent.uid === ownUid() && !shared) || (parent.uid === 0 && (!shared || (parent.mode & 0o1000) !== 0)));
  if (!ok) throw new UploadError('upload_dir_unsafe', 500);
}

export interface SavedUpload {
  id: string;
  name: string;
  size: number;
  kind: UploadKind;
}

export class UploadStore {
  private readonly now: () => number;
  private readonly maxTotal: number;
  private readonly maxAge: number;

  constructor(private readonly d: { root: string; now?: () => number; maxTotal?: number; maxAge?: number }) {
    this.now = d.now ?? Date.now;
    this.maxTotal = d.maxTotal ?? MAX_TOTAL;
    this.maxAge = d.maxAge ?? MAX_AGE_MS;
  }

  get root(): string {
    return this.d.root;
  }

  private async ensureRoot(): Promise<string> {
    await mkdir(this.d.root, { recursive: true, mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    await assertPrivateDir(this.d.root).catch((err) => {
      throw err instanceof UploadError ? err : new UploadError('upload_dir_unsafe', 500);
    });
    return this.d.root;
  }

  private sign(dir: string, deviceId: string): string {
    return `${dir}.${opaqueIdentity('upload', [dir, deviceId]).slice(0, 32)}`;
  }

  /** 边收边写，超过声明的大小或上限立即中止；出错、中断时删掉整个上传目录。 */
  async save(stream: Readable, opts: { name: string; kind: UploadKind; size: number; deviceId: string }): Promise<SavedUpload> {
    const limit = UPLOAD_LIMITS[opts.kind];
    if (!Number.isSafeInteger(opts.size) || opts.size < 1 || opts.size > limit) throw new UploadError('too_large', 413);
    const root = await this.ensureRoot();
    await this.cleanup(opts.size);
    const dirName = randomBytes(12).toString('hex');
    const dir = join(root, dirName);
    await mkdir(dir, { mode: 0o700 });
    try {
      let name = cleanName(opts.name, opts.kind);
      let path = join(dir, name);
      const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      let written = 0;
      try {
        for await (const chunk of stream) {
          const buf = chunk as Buffer;
          written += buf.length;
          if (written > opts.size) throw new UploadError('too_large', 413);
          await file.write(buf);
        }
      } finally {
        await file.close();
      }
      if (written !== opts.size) throw new UploadError('incomplete', 400);
      if (opts.kind === 'image') {
        const head = Buffer.alloc(Math.min(64 * 1024, written));
        const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
        const mime = imageMimeOf(head);
        if (!mime) throw new UploadError('not_image', 415);
        const exts = IMAGE_EXT[mime]!;
        if (!exts.includes(extname(name).toLowerCase())) {
          const fixed = cleanName(`${name.slice(0, name.length - extname(name).length) || 'image'}${exts[0]}`, 'image');
          await rename(path, join(dir, fixed));
          name = fixed;
          path = join(dir, fixed);
        }
      }
      const t = this.now() / 1000;
      await utimes(dir, t, t);
      return { id: this.sign(dirName, opts.deviceId), name, size: written, kind: opts.kind };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** 把附件 id 换回工作站路径：只认这台网关签发、属于这个设备、仍然存在的上传。 */
  async resolve(id: string, deviceId: string): Promise<{ path: string; name: string } | null> {
    const m = ID.exec(id);
    if (!m) return null;
    const expected = Buffer.from(this.sign(m[1]!, deviceId).slice(25));
    const given = Buffer.from(m[2]!);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    const dir = join(this.d.root, m[1]!);
    try {
      const st = await lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return null;
      const entries = await readdir(dir);
      if (entries.length !== 1) return null;
      const path = join(dir, entries[0]!);
      return (await lstat(path)).isFile() ? { path, name: entries[0]! } : null;
    } catch {
      return null;
    }
  }

  /** 删掉过期的上传，并在总量超出时从最旧的删起。只碰网关自己建的随机子目录，不跟随符号链接。 */
  async cleanup(incoming = 0): Promise<void> {
    const names = await readdir(this.d.root).catch(() => [] as string[]);
    const now = this.now();
    const live: Array<{ dir: string; at: number; size: number }> = [];
    for (const name of names) {
      if (!DIR_NAME.test(name)) continue;
      const dir = join(this.d.root, name);
      const st = await lstat(dir).catch(() => null);
      if (!st?.isDirectory() || st.isSymbolicLink()) continue;
      if (now - st.mtimeMs > this.maxAge) {
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      let size = 0;
      for (const entry of await readdir(dir).catch(() => [] as string[])) {
        const f = await lstat(join(dir, entry)).catch(() => null);
        if (f?.isFile()) size += f.size;
      }
      live.push({ dir, at: st.mtimeMs, size });
    }
    live.sort((a, b) => a.at - b.at);
    let total = live.reduce((sum, u) => sum + u.size, 0) + incoming;
    for (const u of live) {
      if (total <= this.maxTotal) break;
      await rm(u.dir, { recursive: true, force: true });
      total -= u.size;
    }
  }
}
