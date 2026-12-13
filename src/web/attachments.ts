// 发给 agent 的图片和文件：上传前在手机上处理。图片缩小并转成 JPEG（也把 iPhone 的 HEIC 换成通用格式），
// 浏览器解不开的图片按普通文件发送。上限和网关一致，超出时当场提示，不浪费流量。

export type AttachmentKind = 'image' | 'file';
export const ATTACHMENT_LIMITS: Record<AttachmentKind, number> = { image: 8 * 1024 * 1024, file: 20 * 1024 * 1024 };
export const MAX_ATTACHMENTS = 4;
const LONG_EDGE = 2048;
const JPEG_QUALITY = 0.85;

export interface PreparedAttachment {
  blob: Blob;
  name: string;
  kind: AttachmentKind;
}

export class AttachmentTooLarge extends Error {
  constructor(readonly fileName: string, readonly kind: AttachmentKind) {
    super('attachment_too_large');
  }
}

export class AttachmentEmpty extends Error {
  constructor(readonly fileName: string, readonly kind: AttachmentKind) {
    super('attachment_empty');
  }
}

/** 长边缩到 2048 像素以内并存成 JPEG；浏览器解不开时返回 null。 */
export async function shrinkImage(file: Blob): Promise<Blob | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  let canvas: HTMLCanvasElement | null = null;
  try {
    const scale = Math.min(1, LONG_EDGE / Math.max(bitmap.width, bitmap.height));
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    // JPEG 没有透明通道：先铺白底，透明截图不会变黑
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const out = canvas;
    return await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    bitmap.close();
  }
}

const IMAGE_NAME = /\.(?:png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i;

export async function prepareAttachment(file: File, shrink: (file: Blob) => Promise<Blob | null> = shrinkImage): Promise<PreparedAttachment> {
  const isImage = file.type.startsWith('image/') || IMAGE_NAME.test(file.name);
  const rawName = file.name || (isImage ? 'image.jpg' : 'file');
  let prepared: PreparedAttachment = { blob: file, name: rawName, kind: 'file' };
  if (isImage) {
    const jpeg = await shrink(file).catch(() => null);
    if (jpeg) {
      const base = file.name.replace(/\.[^.]*$/, '') || 'image';
      prepared = { blob: jpeg, name: `${base}.jpg`, kind: 'image' };
    }
  }
  if (prepared.blob.size < 1) throw new AttachmentEmpty(rawName, prepared.kind);
  if (prepared.blob.size > ATTACHMENT_LIMITS[prepared.kind]) throw new AttachmentTooLarge(rawName, prepared.kind);
  return prepared;
}
