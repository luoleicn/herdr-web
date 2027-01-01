import { timingSafeEqual } from 'node:crypto';
import { TOOL_IMAGE_LABEL } from '../../shared/generated-copy.js';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import type { ChatImage, ChatItem } from '../../shared/types.js';
import { splitAttachmentLines, uploadParts } from '../uploads/lines.js';
import type { TranscriptRef } from '../agents/locate.js';
import { opaqueIdentity } from '../identity.js';

type Format = NonNullable<TranscriptRef['format']>;
type Obj = Record<string, unknown>;

export const MAX_INLINE_BYTES = 1024 * 1024;
export const MAX_IMAGE_RECORD_BYTES = 2 * 1024 * 1024;
const MAX_ENCODED_BYTES = Math.ceil(MAX_INLINE_BYTES / 3) * 4;
const MAX_REFERENCES = 8;
const MAX_MARKDOWN_CHARS = 64 * 1024;

type ImageSource =
  | { kind: 'file'; path: string }
  | { kind: 'inline'; data: string; mime?: string };
type Candidate = { part: number; label: string; source: ImageSource };

export type ReadImages = (record: unknown, offset: number | undefined, part?: number) => ChatImage[];

function object(value: unknown): Obj | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null;
}

function blocks(value: unknown): Obj[] {
  return Array.isArray(value) ? value.slice(0, 128).map(object).filter((v) => v !== null) : [];
}

export function imageMime(path: string): string | null {
  switch (extname(path).toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpeg':
    case '.jpg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    default: return null;
  }
}

function localPath(value: unknown, literal: boolean): string | null {
  if (typeof value !== 'string' || !value || value.length > 4096) return null;
  try {
    const isFileUrl = /^file:/i.test(value);
    const path = isFileUrl ? fileURLToPath(value) : literal ? value : decodeURIComponent(value);
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//') || /[\u0000-\u001f\u007f]/.test(path)) return null;
    return imageMime(path) ? path : null;
  } catch {
    return null;
  }
}

function label(value: unknown, fallback: string): string {
  const safe = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  return (safe || fallback).slice(0, 100).replace(/[\uD800-\uDBFF]$/, '');
}

function collect(format: Format, value: unknown): Candidate[] {
  const row = object(value);
  if (!row) return [];
  const found: Candidate[] = [];
  const seen = new Map<number, Set<string>>();

  function add(part: number, name: string, source: ImageSource) {
    if (found.length >= MAX_REFERENCES) return;
    // Deduplicate within one message block, with no copies of the original image.
    const key = source.kind === 'file' ? source.path : source.data;
    const keys = seen.get(part) ?? new Set<string>();
    if (keys.has(key)) return;
    keys.add(key);
    seen.set(part, keys);
    found.push({ part, label: name, source });
  }

  function file(part: number, value: unknown, alt?: unknown, literal = false) {
    const path = localPath(value, literal);
    if (path) add(part, label(alt, basename(path)), { kind: 'file', path });
  }

  function inline(part: number, value: unknown, mime?: unknown) {
    if (typeof value !== 'string' || value.length > MAX_ENCODED_BYTES + 64) return;
    const url = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(value);
    const data = url ? value.slice(url[0].length) : value;
    const type = url?.[1]?.toLowerCase() ?? mime;
    if (type !== undefined && type !== 'image/png' && type !== 'image/jpeg' && type !== 'image/webp') return;
    if (!data || data.length > MAX_ENCODED_BYTES || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1) return;
    add(part, TOOL_IMAGE_LABEL, { kind: 'inline', data, mime: type });
  }

  function markdown(part: number, value: unknown, toolOutput = false) {
    if (typeof value !== 'string' || found.length >= MAX_REFERENCES) return;
    const text = value.slice(0, MAX_MARKDOWN_CHARS);
    if (!/\.(?:png|jpe?g|webp)\b|%2epng|%2ejpe?g|%2ewebp/i.test(text)) return;
    try {
      marked.walkTokens(marked.lexer(text), (token) => {
        if (token.type === 'image' || token.type === 'link') file(part, token.href, token.text);
      });
    } catch { /* A malformed image reference must not stop the conversation from loading. */ }
    if (!toolOutput) return;
    for (const line of text.split('\n')) {
      const candidate = line.trim().replace(/^`(.+)`$/, '$1');
      const saved = /^(?:screenshot|image|artifact)\s+(?:saved|written)\s+to:?\s+(.+)$/i.exec(candidate);
      if (saved) file(part, saved[1]!.replace(/^`(.+)`$/, '$1'), undefined, true);
      else if (/^(?:\.{1,2})?\//.test(candidate)) file(part, candidate, undefined, true);
    }
  }

  function content(part: number, value: unknown, toolOutput: boolean) {
    markdown(part, value, toolOutput);
    for (const entry of blocks(value)) {
      if (entry.type === 'image' || entry.type === 'input_image' || entry.type === 'output_image') {
        const source = object(entry.source);
        const url = entry.image_url ?? object(entry.image)?.image_url;
        if (url) inline(part, url);
        else if (source?.type === 'base64') inline(part, source.data, source.media_type);
        else inline(part, entry.data, entry.mimeType);
      } else if (entry.type === 'text' || entry.type === 'output_text') {
        markdown(part, entry.text, toolOutput);
      } else if (toolOutput && entry.type === 'resource_link' && typeof entry.mimeType === 'string' && entry.mimeType.startsWith('image/')) {
        file(part, entry.uri, entry.name);
      }
    }
  }

  if (format === 'claude' && row.isMeta !== true && row.isSidechain !== true) {
    const message = object(row.message);
    if (message && Array.isArray(message.content)) {
      message.content.slice(0, 128).forEach((raw: unknown, part: number) => {
        const block = object(raw);
        if (!block) return;
        if (row.type === 'assistant') content(part, [block], false);
        else if (row.type === 'user' && block.type === 'tool_result') content(part, block.content, true);
      });
    }
  } else if (format === 'codex') {
    const payload = object(row.payload);
    if (payload) {
      if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
        content(0, payload.content, false);
      } else if (row.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
        content(0, payload.output, true);
      } else if ((row.type === 'response_item' && payload.type === 'image_generation_call') ||
                 (row.type === 'event_msg' && payload.type === 'image_generation_end')) {
        file(0, payload.saved_path, undefined, true);
        if (found.length === 0) inline(0, payload.result ?? object(payload.image)?.result);
      }
    }
  } else if (format === 'agy' && row.source === 'MODEL') {
    content(0, row.content, row.type !== 'PLANNER_RESPONSE');
  }
  return found;
}

export interface ImageScope {
  paneId: string;
  cwd: string;
  format: Format;
  transcriptId: string;
  /** 手机上传目录：用户消息里指向这里的附件行显示为附件。 */
  uploadRoot?: string;
}

/** 图片指向的本机文件。只留在网关里，不随内容发给手机。 */
const filePaths = new WeakMap<ChatImage, string>();

export function imagePath(image: ChatImage): string | undefined {
  return filePaths.get(image);
}

function sourceKey(source: ImageSource): string {
  return opaqueIdentity('image-source', [source]).slice(0, 24);
}

function signature(scope: ImageScope, locator: string): string {
  return opaqueIdentity('image', [scope.paneId, scope.cwd, scope.format, scope.transcriptId, locator]);
}

export function imageReader(scope: ImageScope): ReadImages {
  const collected = new WeakMap<object, Array<{ part: number; image: ChatImage }>>();
  return (record, offset, part = 0) => {
    if (offset === undefined || !record || typeof record !== 'object') return [];
    let images = collected.get(record);
    if (!images) {
      images = collect(scope.format, record).map(({ source, label, part }, index) => {
        const locator = `${offset}.${index}.${sourceKey(source)}`;
        const image: ChatImage = { id: `${locator}.${signature(scope, locator)}`, label, toolImage: source.kind === 'inline' ? true : undefined };
        if (source.kind === 'file') filePaths.set(image, source.path);
        return { part, image };
      });
      collected.set(record, images);
    }
    return images.filter((entry) => entry.part === part).map((entry) => entry.image);
  };
}

/**
 * 用户消息里的附件行换成附件：图片拿到签过名的 id（只对这个对话有效），其他文件只显示文件名。
 * 发给手机的内容里不带工作站路径。
 */
export function attachmentView(scope: ImageScope): ((item: ChatItem) => ChatItem) | null {
  const root = scope.uploadRoot;
  if (!root) return null;
  return (item) => {
    if (item.kind !== 'user') return item;
    const { text, paths } = splitAttachmentLines(item.text, root);
    if (!paths.length) return item;
    const images: ChatImage[] = [];
    const files: { name: string }[] = [];
    for (const path of paths) {
      const parts = uploadParts(path, root)!;
      if (imageMime(parts.name)) images.push({ id: attachmentImageId(scope, parts.dir), label: label(parts.name, 'image'), attachment: true });
      else files.push({ name: label(parts.name, 'file') });
    }
    return {
      ...item, text,
      ...(images.length ? { images: [...(item.images ?? []), ...images].slice(0, MAX_REFERENCES) } : {}),
      ...(files.length ? { files } : {}),
    };
  };
}

function attachmentImageId(scope: ImageScope, dir: string): string {
  return `a.${dir}.${signature(scope, `a.${dir}`)}`;
}

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** 附件图片的 id 换回上传目录里的随机子目录名；签名不对就不认。 */
export function attachmentLocator(scope: ImageScope, id: string): string | null {
  const match = /^a\.([a-f0-9]{24})\.([a-f0-9]{64})$/.exec(id);
  return match && equalHex(signature(scope, `a.${match[1]}`), match[2]!) ? match[1]! : null;
}

export function imageLocator(scope: ImageScope, id: string) {
  const match = /^(\d{1,16})\.([0-7])\.([a-f0-9]{24})\.([a-f0-9]{64})$/.exec(id);
  if (!match) return null;
  const [, position, ordinal, , mac] = match;
  const key = match[3]!;
  const offset = Number(position);
  if (!Number.isSafeInteger(offset) || !equalHex(signature(scope, `${position}.${ordinal}.${key}`), mac!)) return null;
  return { offset, index: Number(ordinal), key };
}

export function imageSource(format: Format, record: unknown, index: number, key: string): ImageSource | null {
  const source = collect(format, record)[index]?.source;
  return source && sourceKey(source) === key ? source : null;
}
