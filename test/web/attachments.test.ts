// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { AttachmentEmpty, AttachmentTooLarge, prepareAttachment } from '../../src/web/attachments.js';

const sized = (file: File, size: number) => Object.defineProperty(file, 'size', { value: size });

describe('preparing a file to send', () => {
  it('sends ordinary files as they are', async () => {
    const file = new File(['log'], 'build.log', { type: 'text/plain' });
    expect(await prepareAttachment(file, async () => null)).toEqual({ blob: file, name: 'build.log', kind: 'file' });
  });

  it('turns a photo the browser can read into a smaller JPEG', async () => {
    const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
    const photo = new File(['heic'], 'IMG_0001.HEIC', { type: 'image/heic' });
    expect(await prepareAttachment(photo, async () => jpeg)).toEqual({ blob: jpeg, name: 'IMG_0001.jpg', kind: 'image' });
  });

  it('sends an image the browser cannot read as a file', async () => {
    const photo = new File(['raw'], 'scan.tiff', { type: 'image/tiff' });
    expect(await prepareAttachment(photo, async () => null)).toMatchObject({ name: 'scan.tiff', kind: 'file' });
  });

  it('refuses files over the limit before uploading', async () => {
    const big = sized(new File(['x'], 'dump.bin'), 21 * 1024 * 1024);
    await expect(prepareAttachment(big, async () => null)).rejects.toBeInstanceOf(AttachmentTooLarge);
    const image = sized(new Blob(['x'], { type: 'image/jpeg' }), 9 * 1024 * 1024);
    await expect(prepareAttachment(new File(['p'], 'p.png', { type: 'image/png' }), async () => image)).rejects.toBeInstanceOf(AttachmentTooLarge);
    await expect(prepareAttachment(new File([], 'empty.txt'), async () => null)).rejects.toBeInstanceOf(AttachmentEmpty);
    expect(await prepareAttachment(new File(['x'], '', { type: 'text/plain' }), async () => null)).toMatchObject({ name: 'file', kind: 'file' });
  });
});
