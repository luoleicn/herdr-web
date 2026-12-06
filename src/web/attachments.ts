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

/** 长边缩到 2048 像素以内并存成 JPEG；浏览器解不开时返回 null。 */
export async function shrinkImage(file: Blob): Promise<Blob | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  try {
    const scale = Math.min(1, LONG_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    // JPEG 没有透明通道：先铺白底，透明截图不会变黑
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  } finally {
    bitmap.close();
  }
}

const IMAGE_NAME = /\.(?:png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i;

export async function prepareAttachment(file: File, shrink: (file: Blob) => Promise<Blob | null> = shrinkImage): Promise<PreparedAttachment> {
  let prepared: PreparedAttachment = { blob: file, name: file.name, kind: 'file' };
  if (file.type.startsWith('image/') || IMAGE_NAME.test(file.name)) {
    const jpeg = await shrink(file).catch(() => null);
    if (jpeg) {
      const base = file.name.replace(/\.[^.]*$/, '') || 'image';
      prepared = { blob: jpeg, name: `${base}.jpg`, kind: 'image' };
    }
  }
  if (prepared.blob.size < 1 || prepared.blob.size > ATTACHMENT_LIMITS[prepared.kind]) throw new AttachmentTooLarge(file.name, prepared.kind);
  return prepared;
}
