import * as fs from 'node:fs/promises';
import { describe, it, expect, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { attachmentLine, cleanName, splitAttachmentLines, UploadStore } from '../../src/server/uploads/store.js';
import { uploadFile } from '../../src/server/uploads/files.js';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>() }));

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const body = (...chunks: (string | Buffer)[]) => Readable.from(chunks.map((c) => Buffer.from(c)));
const fresh = () => join(mkdtempSync(join(tmpdir(), 'hw-up-')), 'uploads');

describe('upload file names', () => {
  it('keeps a readable name and removes anything that could escape or disguise it', () => {
    expect(cleanName('build.log', 'file')).toBe('build.log');
    expect(cleanName('../../etc/passwd', 'file')).toBe('_.._etc_passwd');
    expect(cleanName('..', 'file')).toBe('file');
    expect(cleanName('.env', 'file')).toBe('env');
    expect(cleanName('report\u202Egpj.exe', 'file')).toBe('reportgpj.exe');
    expect(cleanName('a\u200Bb\u0007c.txt', 'file')).toBe('abc.txt');
    expect(cleanName('x\u009By.txt', 'file')).toBe('xy.txt');
    expect(cleanName('', 'image')).toBe('image.jpg');
    const long = cleanName(`${'名'.repeat(150)}.txt`, 'file');
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
    expect([...long].length).toBeLessThanOrEqual(100);
    expect(long.endsWith('.txt')).toBe(true);
    const longAscii = cleanName(`${'a'.repeat(150)}.txt`, 'file');
    expect([...longAscii].length).toBe(100);
    expect(longAscii.endsWith('.txt')).toBe(true);
  });
});

describe('upload store', () => {
  it('saves a file privately and resolves it only for the device that uploaded it', async () => {
    const root = fresh();
    const store = new UploadStore({ root });
    const saved = await store.save(body('line one\n', 'line two\n'), { name: 'build.log', kind: 'file', size: 18, deviceId: 'dev-a' });
    expect(saved).toMatchObject({ name: 'build.log', size: 18, kind: 'file' });
    expect(saved.id).not.toContain('/');
    const found = await store.resolve(saved.id, 'dev-a');
    expect(found?.path.startsWith(`${root}/`)).toBe(true);
    expect(readFileSync(found!.path, 'utf8')).toBe('line one\nline two\n');
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
    expect(lstatSync(found!.path).mode & 0o777).toBe(0o600);
    expect(await store.resolve(saved.id, 'dev-b')).toBeNull();
    expect(await store.resolve(saved.id.replace(/.$/, (c) => (c === '0' ? '1' : '0')), 'dev-a')).toBeNull();
    expect(await store.resolve('not-an-id', 'dev-a')).toBeNull();
  });

  it('gives an image the extension of its real format and refuses images that are not images', async () => {
    const store = new UploadStore({ root: fresh() });
    const saved = await store.save(body(PNG), { name: 'photo.jpg', kind: 'image', size: PNG.length, deviceId: 'dev' });
    expect(saved.name).toBe('photo.png');
    await expect(store.save(body('<html>'), { name: 'x.png', kind: 'image', size: 6, deviceId: 'dev' }))
      .rejects.toMatchObject({ code: 'not_image', status: 415 });
  });

  it('stops at the declared size or the limit and leaves nothing behind', async () => {
    const root = fresh();
    const store = new UploadStore({ root });
    await expect(store.save(body('12345', '67890'), { name: 'a.txt', kind: 'file', size: 5, deviceId: 'dev' }))
      .rejects.toMatchObject({ code: 'too_large', status: 413 });
    await expect(store.save(body('123'), { name: 'a.txt', kind: 'file', size: 5, deviceId: 'dev' }))
      .rejects.toMatchObject({ code: 'incomplete', status: 400 });
    await expect(store.save(body('x'), { name: 'a.txt', kind: 'file', size: 21 * 1024 * 1024, deviceId: 'dev' }))
      .rejects.toMatchObject({ code: 'too_large', status: 413 });
    expect(readdirSync(root)).toEqual([]);
  });

  it('refuses an upload directory that is a link or that other users can write', async () => {
    const base = mkdtempSync(join(tmpdir(), 'hw-up-'));
    const target = join(base, 'elsewhere');
    mkdirSync(target);
    symlinkSync(target, join(base, 'uploads'));
    await expect(new UploadStore({ root: join(base, 'uploads') }).save(body('x'), { name: 'a', kind: 'file', size: 1, deviceId: 'd' }))
      .rejects.toMatchObject({ code: 'upload_dir_unsafe' });
    const open = join(base, 'open');
    mkdirSync(open);
    chmodSync(open, 0o777);
    await expect(new UploadStore({ root: open }).save(body('x'), { name: 'a', kind: 'file', size: 1, deviceId: 'd' }))
      .rejects.toMatchObject({ code: 'upload_dir_unsafe' });
  });

  it('reserves capacity during concurrent writes and releases it after failure', async () => {
    const store = new UploadStore({ root: fresh(), maxTotal: 10 });
    const opts = { name: 'a.txt', kind: 'file' as const, size: 8, deviceId: 'dev' };
    let started!: () => void, finish!: () => void;
    const ready = new Promise<void>((r) => { started = r; });
    const gate = new Promise<void>((r) => { finish = r; });
    const first = store.save(Readable.from((async function* () {
      started();
      await gate;
      yield Buffer.from('short');
    })()), opts);
    await ready;
    try {
      await expect(store.save(body('12345678'), opts)).rejects.toMatchObject({ code: 'upload_busy' });
    } finally {
      finish();
      await expect(first).rejects.toMatchObject({ code: 'incomplete' });
    }
    await expect(store.save(body('12345678'), opts)).resolves.toMatchObject({ size: 8 });
  });

  it('expires uploads even when there are no subsequent writes', async () => {
    let now = Date.now();
    const store = new UploadStore({ root: fresh(), now: () => now, maxAge: 1000 });
    const saved = await store.save(body('a'), { name: 'a.txt', kind: 'file', size: 1, deviceId: 'd' });
    now += 2000;
    expect(await store.resolve(saved.id, 'd')).toBeNull();
  });

  it('counts additional files without blocking other uploads or following links', async () => {
    const root = fresh();
    let now = Date.now();
    const store = new UploadStore({ root, now: () => now, maxTotal: 10 });
    const upload = () => store.save(body('aa'), { name: 'a.txt', kind: 'file', size: 2, deviceId: 'd' });
    const a = await upload();
    const dir = join(root, a.id.split('.')[0]!);
    writeFileSync(join(dir, 'preview.txt'), '12345');
    symlinkSync('/nonexistent', join(dir, 'link'));
    await store.cleanup();
    now += 1000;
    await upload();
    expect(existsSync(dir)).toBe(true);
    now += 1000;
    await upload();
    expect(existsSync(dir)).toBe(false);
  });

  it('cleans excess expired entries in one pass and tolerates vanishing directories and files', async () => {
    const root = fresh();
    mkdirSync(root, { mode: 0o700 });
    const store = new UploadStore({ root, maxAge: 1000 });
    const fakeDir = (children: string[]) => ({
      async *[Symbol.asyncIterator]() {
        for (const name of children) yield { name, isDirectory: () => true };
      },
    }) as unknown as import('node:fs').Dir;
    const names = Array.from({ length: 4100 }, (_, i) => i.toString(16).padStart(24, '0'));
    const realStat = fs.lstat;
    const absent = () => Promise.reject(Object.assign(new Error('vanished'), { code: 'ENOENT' }));
    const original = await realStat(root);
    try {
      vi.spyOn(fs, 'opendir').mockImplementation(async (p) => {
        if (p === root) return fakeDir(names);
        if (p === join(root, names[1]!)) return absent();
        return fakeDir(['gone.txt']);
      });
      vi.spyOn(fs, 'lstat').mockImplementation(async (p) => {
        if (!String(p).startsWith(root + '/')) return realStat(p);
        if (p === join(root, names[0]!) || String(p).endsWith('gone.txt')) return absent();
        return p === join(root, names[1]!) || p === join(root, names[2]!) ? original : { ...original, isDirectory: () => true, mtimeMs: 0 };
      });
      const remove = vi.spyOn(fs, 'rm').mockResolvedValue();
      await store.cleanup();
      expect(remove).toHaveBeenCalledTimes(4097);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('removes uploads older than the retention and the oldest ones beyond the total, but nothing else', async () => {
    const root = fresh();
    let now = 1_800_000_000_000;
    const store = new UploadStore({ root, now: () => now, maxTotal: 10, maxAge: 1000 });
    const first = await store.save(body('aaaa'), { name: 'a.txt', kind: 'file', size: 4, deviceId: 'd' });
    const second = await store.save(body('bbbb'), { name: 'b.txt', kind: 'file', size: 4, deviceId: 'd' });
    const firstDir = (await store.resolve(first.id, 'd'))!.path.split('/').at(-2)!;
    utimesSync(join(root, firstDir), new Date(now - 500), new Date(now - 500));
    writeFileSync(join(root, 'not-ours.txt'), 'keep');
    await store.save(body('cccc'), { name: 'c.txt', kind: 'file', size: 4, deviceId: 'd' });
    expect(await store.resolve(first.id, 'd')).toBeNull();
    expect(await store.resolve(second.id, 'd')).not.toBeNull();
    now += 5000;
    await store.cleanup();
    expect(await store.resolve(second.id, 'd')).toBeNull();
    expect(existsSync(join(root, 'not-ours.txt'))).toBe(true);
  });

  it('saves long CJK filenames without ENAMETOOLONG and accepts JPEGs with >64 KiB EXIF metadata', async () => {
    const root = fresh();
    const store = new UploadStore({ root: `${root}/` });
    const cjk = await store.save(body('ok'), { name: `${'名'.repeat(150)}.txt`, kind: 'file', size: 2, deviceId: 'd' });
    expect(Buffer.byteLength(cjk.name)).toBeLessThanOrEqual(200);
    expect(await store.resolve(cjk.id, 'd')).not.toBeNull();

    // Build a synthetic JPEG with two 40 KiB APP1 segments before SOF0 (>64 KiB metadata header).
    const app1Payload = Buffer.alloc(40_000, 0x41);
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (app1Payload.length + 2) >> 8, (app1Payload.length + 2) & 0xff]), app1Payload]);
    const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20, 0x01, 0x01, 0x11, 0x00]);
    const bigExifJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, app1, sof0, Buffer.from([0xff, 0xd9])]);
    const img = await store.save(body(bigExifJpeg), { name: 'camera.jpg', kind: 'image', size: bigExifJpeg.length, deviceId: 'd' });
    expect(img).toMatchObject({ name: 'camera.jpg', kind: 'image', size: bigExifJpeg.length });
    expect(await uploadFile(root, '../escape')).toBeNull();
  });
});

describe('attachment lines', () => {
  it('writes the line in the phone language and finds only lines that point into the upload directory', () => {
    const root = '/tmp/herdr-web-1000/uploads';
    const path = `${root}/0123456789abcdef01234567/build.log`;
    expect(attachmentLine('zh', path)).toBe(`附件：${path}`);
    expect(attachmentLine('en', path)).toBe(`Attachment: ${path}`);
    const text = ['看一下这个日志', '', attachmentLine('zh', path), `附件：/etc/passwd`, attachmentLine('en', `${root}/0123456789abcdef01234567/shot.png`)].join('\n');
    expect(splitAttachmentLines(text, root)).toEqual({
      text: '看一下这个日志\n\n附件：/etc/passwd',
      paths: [path, `${root}/0123456789abcdef01234567/shot.png`],
    });
    expect(splitAttachmentLines(text, `${root}/`).paths).toEqual([path, `${root}/0123456789abcdef01234567/shot.png`]);
    expect(splitAttachmentLines('plain', root)).toEqual({ text: 'plain', paths: [] });
  });
});
