import type { FileHandle } from 'node:fs/promises';
import type { ChatItem, PromptIndex, PromptIndexItem } from '../../shared/types.js';
import type { TranscriptRef } from '../agents/locate.js';
import { splitAttachmentLines } from '../uploads/lines.js';
import { openTranscript, type TranscriptFile } from './file.js';
import { imageMime } from './images.js';
import { FORMATS, type TranscriptFormat } from './records.js';
import { CHUNK } from './scan.js';

type FormatName = NonNullable<TranscriptRef['format']>;

export const PROMPT_INDEX_SCAN_BYTES = 16 * 1024 * 1024;
export const PROMPT_INDEX_MAX_ITEMS = 200;
const INCREMENTAL_MAX_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const PREVIEW_CHARS = 160;
const MAX_CACHE_ENTRIES = 16;

interface CachedIndex {
  size: number;
  mtimeMs: number;
  end: number;
  items: PromptIndexItem[];
  truncated: boolean;
}

const cache = new Map<string, CachedIndex>();

export function clearPromptIndexCache(): void {
  cache.clear();
}

function quickNeedle(format: FormatName): Buffer {
  return format === 'agy' ? Buffer.from('"USER_INPUT"') : Buffer.from('"user"');
}

function summarizePreview(text: string): string {
  const lines = text
    .slice(0, 4096)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  let joined = lines[0]!;
  if (joined.length < PREVIEW_CHARS && lines.length > 1) {
    joined = `${joined} ${lines[1]}`;
  }
  if (joined.length <= PREVIEW_CHARS) return joined;
  return `${joined.slice(0, PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function toIndexItem(
  rawLine: Buffer,
  offset: number,
  fmt: TranscriptFormat,
  needle: Buffer,
  uploadRoot?: string,
): PromptIndexItem | null {
  if (rawLine.length === 0 || !rawLine.includes(needle)) return null;
  let value: unknown;
  try {
    value = JSON.parse(rawLine.toString('utf8'));
  } catch {
    return null;
  }
  if (!fmt.startsTurn(value)) return null;
  const parsed = fmt.parse([value], [offset], false, undefined, true);
  const users = parsed.filter((item): item is Extract<ChatItem, { kind: 'user' }> => item.kind === 'user');
  if (!users.length) return null;

  const first = users[0]!;
  const rawText = users.map((u) => u.text).filter(Boolean).join('\n');
  let cleanText = rawText;
  let images = 0;
  let files = 0;
  if (uploadRoot) {
    const split = splitAttachmentLines(rawText, uploadRoot);
    cleanText = split.text;
    for (const p of split.paths) {
      if (imageMime(p)) images++;
      else files++;
    }
  }
  const preview = summarizePreview(cleanText);
  return {
    id: first.id,
    offset,
    ts: first.ts,
    preview,
    ...(images > 0 ? { images } : {}),
    ...(files > 0 ? { files } : {}),
  };
}

function extractLinesFromBuffer(
  buf: Buffer,
  baseOffset: number,
  fmt: TranscriptFormat,
  needle: Buffer,
  uploadRoot?: string,
): PromptIndexItem[] {
  const found: PromptIndexItem[] = [];
  for (let start = 0; start < buf.length;) {
    const nl = buf.indexOf(0x0a, start);
    if (nl < 0) break;
    const item = toIndexItem(buf.subarray(start, nl), baseOffset + start, fmt, needle, uploadRoot);
    if (item) found.push(item);
    start = nl + 1;
  }
  return found;
}

async function scanPromptsBackward(
  file: FileHandle,
  size: number,
  fmt: TranscriptFormat,
  needle: Buffer,
  opts: { maxBytes: number; maxItems: number; uploadRoot?: string },
): Promise<{ items: PromptIndexItem[]; end: number; truncated: boolean }> {
  const floor = Math.max(0, size - opts.maxBytes);
  let pos = size;
  let fileEnd: number | null = null;
  let tailParts: Buffer[] = [];
  let tailBytes = 0;
  let tailOversized = false;
  const collected: PromptIndexItem[] = [];
  let truncated = false;

  while (pos > floor) {
    const len = Math.min(CHUNK, pos - floor);
    const raw = Buffer.allocUnsafe(len);
    pos -= len;
    const { bytesRead } = await file.read(raw, 0, len, pos);
    if (bytesRead !== len) throw new Error('Transcript changed while reading');
    let chunk = raw;

    if (fileEnd === null) {
      const last = chunk.lastIndexOf(0x0a);
      if (last < 0) continue;
      fileEnd = pos + last + 1;
      chunk = chunk.subarray(0, last + 1);
    }

    const first = chunk.indexOf(0x0a);
    if (pos > 0 && first < 0) {
      if (!tailOversized) {
        if (tailBytes + chunk.length > MAX_LINE_BYTES) {
          tailParts = [];
          tailBytes = 0;
          tailOversized = true;
        } else {
          tailParts.push(chunk);
          tailBytes += chunk.length;
        }
      }
      continue;
    }

    const cut = pos === 0 ? 0 : first + 1;
    let complete: Buffer;
    if (tailOversized) {
      // Drop the oversized split line (from the last newline in chunk onwards), keep earlier complete lines.
      const lastInTail = chunk.lastIndexOf(0x0a);
      complete = lastInTail >= cut ? chunk.subarray(cut, lastInTail + 1) : Buffer.alloc(0);
    } else if (tailParts.length) {
      complete = Buffer.concat([chunk.subarray(cut), ...tailParts.reverse()]);
    } else {
      complete = chunk.subarray(cut);
    }

    if (complete.length > 0) {
      const chunkItems = extractLinesFromBuffer(complete, pos + cut, fmt, needle, opts.uploadRoot);
      for (let i = chunkItems.length - 1; i >= 0; i--) {
        if (collected.length >= opts.maxItems) {
          truncated = true;
          break;
        }
        collected.push(chunkItems[i]!);
      }
      if (truncated) break;
    }

    tailParts = cut ? [chunk.subarray(0, cut)] : [];
    tailBytes = cut;
    tailOversized = false;
  }

  if (pos > 0 && !truncated) truncated = true;
  collected.reverse();
  return { items: collected, end: fileEnd ?? 0, truncated };
}

async function scanPromptsForward(
  file: FileHandle,
  from: number,
  size: number,
  fmt: TranscriptFormat,
  needle: Buffer,
  uploadRoot?: string,
): Promise<{ items: PromptIndexItem[]; end: number }> {
  const found: PromptIndexItem[] = [];
  let pos = from;
  let end = from;
  let carry = Buffer.alloc(0);
  let carryOffset = from;
  let carryOversized = false;

  while (pos < size) {
    const len = Math.min(CHUNK, size - pos);
    const chunk = Buffer.allocUnsafe(len);
    const { bytesRead } = await file.read(chunk, 0, len, pos);
    if (bytesRead === 0) break;
    const view = chunk.subarray(0, bytesRead);

    let lineStart = 0;
    while (lineStart < view.length) {
      const nl = view.indexOf(0x0a, lineStart);
      if (nl < 0) break;
      const piece = view.subarray(lineStart, nl);
      if (carry.length > 0 || carryOversized) {
        if (!carryOversized && carry.length + piece.length <= MAX_LINE_BYTES) {
          const line = Buffer.concat([carry, piece]);
          const item = toIndexItem(line, carryOffset, fmt, needle, uploadRoot);
          if (item) found.push(item);
        }
        carry = Buffer.alloc(0);
        carryOversized = false;
      } else {
        const item = toIndexItem(piece, pos + lineStart, fmt, needle, uploadRoot);
        if (item) found.push(item);
      }
      end = pos + nl + 1;
      lineStart = nl + 1;
    }

    if (lineStart < view.length) {
      const rem = view.subarray(lineStart);
      if (carry.length === 0 && !carryOversized) carryOffset = pos + lineStart;
      if (!carryOversized) {
        if (carry.length + rem.length > MAX_LINE_BYTES) {
          carry = Buffer.alloc(0);
          carryOversized = true;
        } else {
          carry = carry.length > 0 ? Buffer.concat([carry, rem]) : Buffer.from(rem);
        }
      }
    }
    pos += bytesRead;
  }

  return { items: found, end };
}

function cacheKey(transcriptId: string, uploadRoot?: string): string {
  return uploadRoot ? `${transcriptId}\0${uploadRoot}` : transcriptId;
}

function storeCache(key: string, entry: CachedIndex): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
}

export async function readPromptIndex(
  source: TranscriptFile,
  format: FormatName,
  opts: { uploadRoot?: string; maxBytes?: number; maxItems?: number } = {},
): Promise<PromptIndex> {
  const fmt = FORMATS[format];
  const needle = quickNeedle(format);
  const maxBytes = opts.maxBytes ?? PROMPT_INDEX_SCAN_BYTES;
  const maxItems = opts.maxItems ?? PROMPT_INDEX_MAX_ITEMS;
  const customLimits = opts.maxBytes !== undefined || opts.maxItems !== undefined;

  const { file, size, mtimeMs, transcriptId } = await openTranscript(source);
  try {
    const key = cacheKey(transcriptId, opts.uploadRoot);
    const cached = !customLimits ? cache.get(key) : undefined;

    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
      storeCache(key, cached);
      return {
        mode: 'prompts',
        transcriptId,
        items: cached.items,
        ...(cached.truncated ? { truncated: true as const } : {}),
      };
    }

    if (cached && size >= cached.size && cached.end <= size && size - cached.end <= INCREMENTAL_MAX_BYTES) {
      const delta = await scanPromptsForward(file, cached.end, size, fmt, needle, opts.uploadRoot);
      let items = delta.items.length ? [...cached.items, ...delta.items] : cached.items;
      let truncated = cached.truncated;
      if (items.length > maxItems) {
        items = items.slice(items.length - maxItems);
        truncated = true;
      }
      const next: CachedIndex = { size, mtimeMs, end: delta.end, items, truncated };
      storeCache(key, next);
      return {
        mode: 'prompts',
        transcriptId,
        items,
        ...(truncated ? { truncated: true as const } : {}),
      };
    }

    const scanned = await scanPromptsBackward(file, size, fmt, needle, { maxBytes, maxItems, uploadRoot: opts.uploadRoot });
    if (!customLimits) {
      storeCache(key, { size, mtimeMs, end: scanned.end, items: scanned.items, truncated: scanned.truncated });
    }
    return {
      mode: 'prompts',
      transcriptId,
      items: scanned.items,
      ...(scanned.truncated ? { truncated: true as const } : {}),
    };
  } finally {
    await file.close();
  }
}
