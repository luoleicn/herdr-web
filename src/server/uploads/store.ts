// 手机发来的图片和文件：存在工作站上的私有临时目录里，消息里只带路径。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, rm, chmod, utimes } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { opaqueIdentity } from '../identity.js';
import { MAX_AGE_MS, uploadFile } from './files.js';
import { imageMimeOfFile } from '../transcripts/image-files.js';

export type UploadKind = 'image' | 'file';
export const UPLOAD_LIMITS: Record<UploadKind, number> = { image: 8 * 1024 * 1024, file: 20 * 1024 * 1024 };
export const MAX_ATTACHMENTS = 4;
const MAX_TOTAL = 500 * 1024 * 1024;
const MAX_DIRECTORIES = 4096;
// 允许一次扫描处理超过保留数量的旧目录。子项共用预算，避免异常目录使读取量失去上限。
const ROOT_SCAN_LIMIT = 2 * MAX_DIRECTORIES;
const CHILD_SCAN_LIMIT = 4 * MAX_DIRECTORIES;

function missing(err: unknown): null {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
  throw err;
}

async function* entries(path: string) {
  try {
    const dir = await opendir(path);
    for await (const entry of dir) yield entry;
  } catch (err) {
    missing(err);
  }
}

const NAME_MAX = 100;
const NAME_MAX_BYTES = 200;
const EXT_MAX_CHARS = 16;
const EXT_MAX_BYTES = 32;
const DIR_NAME = /^[a-f0-9]{24}$/;

function normalizeRoot(root: string): string {
  return root.length > 1 ? root.replace(/\/+$/, '') || '/' : root;
}
const ID = /^([a-f0-9]{24})\.([a-f0-9]{32})$/;
const IMAGE_EXT: Record<string, string[]> = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'] };

export class UploadError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

/**
 * 只用来显示和保留扩展名的文件名：去掉控制字符、零宽字符和双向文本控制符（它们能让名字看起来像别的），
 * 路径分隔符换成下划线，去掉开头的点（也就排除了 . 和 ..），最多 100 个字符且不超过 200 字节（低于 Linux 255 字节上限）。
 */
export function cleanName(name: string, kind: UploadKind): string {
  let n = name.normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[\\/]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  const chars = [...n];
  if (chars.length > NAME_MAX || Buffer.byteLength(n) > NAME_MAX_BYTES) {
    const rawExt = [...extname(n)];
    const extChars: string[] = [];
    let extBytes = 0;
    for (const ch of rawExt) {
      const b = Buffer.byteLength(ch);
      if (extChars.length >= EXT_MAX_CHARS || extBytes + b > EXT_MAX_BYTES) break;
      extChars.push(ch);
      extBytes += b;
    }
    const ext = extChars.join('');
    const maxStemChars = Math.max(0, NAME_MAX - extChars.length);
    const maxStemBytes = Math.max(0, NAME_MAX_BYTES - extBytes);
    const stemLimit = rawExt.length ? chars.length - rawExt.length : chars.length;
    const stemChars: string[] = [];
    let stemBytes = 0;
    for (let i = 0; i < stemLimit && stemChars.length < maxStemChars; i++) {
      const ch = chars[i]!;
      const b = Buffer.byteLength(ch);
      if (stemBytes + b > maxStemBytes) break;
      stemChars.push(ch);
      stemBytes += b;
    }
    n = (stemChars.join('') + ext).replace(/^\.+/, '');
  }
  return n || (kind === 'image' ? 'image.jpg' : 'file');
}

export { attachmentLine, splitAttachmentLines } from './lines.js';

const ownUid = () => process.getuid?.() ?? -1;

/** 目录必须是本用户的真实目录且其他人不能写；向上直至根目录的每个祖先目录也不能是符号链接或非粘滞共享目录。 */
async function assertPrivateDir(path: string): Promise<void> {
  const clean = normalizeRoot(path);
  const st = await lstat(clean);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== ownUid() || (st.mode & 0o022) !== 0) {
    throw new UploadError('upload_dir_unsafe', 500);
  }
  if ((st.mode & 0o777) !== 0o700) await chmod(clean, 0o700);
  for (let dir = dirname(clean); ; dir = dirname(dir)) {
    const parent = await lstat(dir);
    const shared = (parent.mode & 0o022) !== 0;
    const ok = parent.isDirectory() && !parent.isSymbolicLink() &&
      ((parent.uid === ownUid() && !shared) || (parent.uid === 0 && (!shared || (parent.mode & 0o1000) !== 0)));
    if (!ok) throw new UploadError('upload_dir_unsafe', 500);
    if (dir === dirname(dir)) break;
  }
}

export interface SavedUpload {
  id: string;
  name: string;
  size: number;
  kind: UploadKind;
}

export class UploadStore {
  // 只串行化配额检查与预留，上传流仍可并发写入。
  private maintenance: Promise<void> = Promise.resolve();
  private readonly reserved = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxTotal: number;
  private readonly maxAge: number;

  private readonly rootDir: string;

  constructor(private readonly d: { root: string; now?: () => number; maxTotal?: number; maxAge?: number }) {
    this.rootDir = normalizeRoot(d.root);
    this.now = d.now ?? Date.now;
    this.maxTotal = d.maxTotal ?? MAX_TOTAL;
    this.maxAge = d.maxAge ?? MAX_AGE_MS;
  }

  get root(): string {
    return this.rootDir;
  }

  private async ensureRoot(): Promise<string> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    await assertPrivateDir(this.rootDir).catch((err) => {
      throw err instanceof UploadError ? err : new UploadError('upload_dir_unsafe', 500);
    });
    return this.rootDir;
  }

  private sign(dir: string, deviceId: string): string {
    return `${dir}.${opaqueIdentity('upload', [dir, deviceId]).slice(0, 32)}`;
  }

  /** 边收边写，超过声明的大小或上限立即中止；出错、中断时删掉整个上传目录。 */
  async save(stream: Readable, opts: { name: string; kind: UploadKind; size: number; deviceId: string }): Promise<SavedUpload> {
    const limit = UPLOAD_LIMITS[opts.kind];
    if (!Number.isSafeInteger(opts.size) || opts.size < 1 || opts.size > limit) throw new UploadError('too_large', 413);
    const root = await this.ensureRoot();
    const dirName = randomBytes(12).toString('hex');
    const dir = join(root, dirName);
    await this.exclusive(async () => {
      await this.makeRoom(opts.size);
      await mkdir(dir, { mode: 0o700 }).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new UploadError('upload_busy', 503);
        throw err;
      });
      this.reserved.set(dir, opts.size);
    });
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
          await file.writeFile(buf);
        }
      } finally {
        await file.close();
      }
      if (written !== opts.size) throw new UploadError('incomplete', 400);
      if (opts.kind === 'image') {
        const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        let mime: string | null;
        try { mime = await imageMimeOfFile(fh, written); } finally { await fh.close(); }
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
    } finally {
      this.reserved.delete(dir);
    }
  }

  /** 把附件 id 换回工作站路径：只认这台网关签发、属于这个设备、仍然存在的上传。 */
  async resolve(id: string, deviceId: string): Promise<{ path: string; name: string } | null> {
    const m = ID.exec(id);
    if (!m) return null;
    const expected = Buffer.from(this.sign(m[1]!, deviceId).slice(25));
    const given = Buffer.from(m[2]!);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    const file = await uploadFile(this.root, m[1]!, this.now(), this.maxAge).catch(() => null);
    return file ? { path: file, name: basename(file) } : null;
  }

  private exclusive(run: () => Promise<void>): Promise<void> {
    const result = this.maintenance.then(run);
    this.maintenance = result.catch(() => {});
    return result;
  }

  cleanup(): Promise<void> {
    return this.exclusive(async () => {
      if (!await lstat(this.root).catch(missing)) return;
      await assertPrivateDir(this.root);
      await this.makeRoom(0);
    });
  }

  private async makeRoom(incoming: number): Promise<void> {
    // 在扫描中途完成的流仍按预留大小计一次。
    const active = new Map(this.reserved);
    const reserved = [...active.values()].reduce((a, b) => a + b, 0);
    if (reserved + incoming > this.maxTotal) throw new UploadError('upload_busy', 503);
    const now = this.now();
    const live: Array<{ dir: string; at: number; size: number }> = [];
    let scanned = 0;
    let remaining = CHILD_SCAN_LIMIT;
    let complete = true;
    for await (const entry of entries(this.root)) {
      if (++scanned > ROOT_SCAN_LIMIT) {
        complete = false;
        break;
      }
      if (!DIR_NAME.test(entry.name) || !entry.isDirectory()) continue;
      const dir = join(this.root, entry.name);
      if (active.has(dir)) continue;
      const st = await lstat(dir).catch(missing);
      if (!st?.isDirectory()) continue;
      if (now - st.mtimeMs >= this.maxAge) {
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      // 工具可能在附件旁写入缩略图。统计所有普通文件，不跟随链接。
      let size = 0;
      const pending = [dir];
      while (pending.length && remaining > 0) {
        const folder = pending.pop()!;
        for await (const child of entries(folder)) {
          if (--remaining < 0) break;
          const path = join(folder, child.name);
          const f = await lstat(path).catch(missing);
          if (f?.isFile()) size += f.size;
          else if (f?.isDirectory()) pending.push(path);
        }
      }
      if (pending.length || remaining < 0) complete = false;
      live.push({ dir, at: st.mtimeMs, size });
    }
    // 无法接收新上传时不为它提前删除有效文件，仍可回收已有的超额部分。
    const requested = complete ? incoming : 0;
    live.sort((a, b) => a.at - b.at);
    let total = live.reduce((sum, u) => sum + u.size, reserved + requested);
    let slots = live.length + active.size + Number(requested > 0);
    for (const u of live) {
      if (total <= this.maxTotal && slots <= MAX_DIRECTORIES) break;
      await rm(u.dir, { recursive: true, force: true });
      total -= u.size;
      slots--;
    }
    // 超出整次扫描预算时，已完成的过期清理仍然有效；无法核实空间时不接收新文件。
    if (incoming && (!complete || slots > MAX_DIRECTORIES)) throw new UploadError('upload_busy', 503);
  }
}
