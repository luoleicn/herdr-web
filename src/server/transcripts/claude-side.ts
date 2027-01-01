// Claude Code 把侧边对话（/btw）整份写进主对话的记录：每次更新一行，关闭时写一行空的。
// 主对话忙的时候要等这一轮结束才写，期间的内容从屏幕上补。
import type { FileHandle } from 'node:fs/promises';
import type { SideEntry } from '../../shared/types.js';
import type { ScreenSide } from '../agents/claude-side.js';
import { openTranscript, type TranscriptFile } from './file.js';

const MARK = Buffer.from('"cc-plugin-btw"');
const WINDOW_BYTES = 1024 * 1024;
const LOOKBACK_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_CHATS = 8;
const MAX_ENTRIES = 20;
const MAX_ANSWER_CHARS = 20_000;
const MAX_CACHED = 16;

type Chat = { id: string; entries: SideEntry[] };
type Row = { id: string; entries: SideEntry[] | null };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function clip(text: string): string {
  return text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}…` : text;
}

function parseRow(line: string): Row | null {
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(rec) || rec.type !== 'system' || rec.isSidechain === true || !isObj(rec.pluginRow)) return null;
  const { plugin, name, data } = rec.pluginRow;
  // isBase 是回退对话时带上的旧内容，不代表现在的侧边对话
  if (plugin !== 'cc-plugin-btw' || name !== 'state:kept' || !isObj(data) || data.key !== 'chat' || data.isBase === true) return null;
  if (typeof data.id !== 'string') return null;
  const entries = (Array.isArray(data.value) ? data.value : []).filter(isObj)
    .filter((e) => typeof e.question === 'string')
    .slice(-MAX_ENTRIES)
    .map((e): SideEntry => ({
      question: clip(e.question as string),
      answer: typeof e.answer === 'string' && e.answer ? clip(e.answer) : null,
    }));
  return { id: data.id, entries: entries.length ? entries : null };
}

/** 从后往前给出 [floor, end) 里的状态行。只解析含标记的行，大段对话不进 JSON 解析。 */
async function* rowsBackward(file: FileHandle, floor: number, end: number): AsyncGenerator<Row> {
  let rest = Buffer.alloc(0);
  for (let pos = end; pos > floor;) {
    const start = Math.max(floor, pos - WINDOW_BYTES);
    const head = Buffer.alloc(pos - start);
    const { bytesRead } = await file.read(head, 0, head.length, start);
    if (bytesRead !== head.length) throw new Error('Transcript changed while reading');
    pos = start;
    const chunk = Buffer.concat([head, rest]);
    // 开头可能是半行，留给前一个窗口拼完整
    const cut = start === floor ? 0 : chunk.indexOf(0x0a) + 1;
    if (!cut && start !== floor) {
      rest = chunk.length > MAX_LINE_BYTES ? Buffer.alloc(0) : chunk;
      continue;
    }
    for (let at = chunk.lastIndexOf(MARK); at >= cut;) {
      const from = chunk.lastIndexOf(0x0a, at) + 1;
      const to = chunk.indexOf(0x0a, at);
      const row = to < 0 ? null : parseRow(chunk.toString('utf8', from, to));
      if (row) yield row;
      at = from > 0 ? chunk.lastIndexOf(MARK, from - 1) : -1;
    }
    rest = Buffer.from(chunk.subarray(0, cut));
  }
}

/** 还没关闭的侧边对话，最近更新的在前。closed 收集路过的已关闭标识。 */
async function openChats(file: FileHandle, floor: number, end: number, closed: Set<string>): Promise<Chat[]> {
  const chats: Chat[] = [];
  for await (const { id, entries } of rowsBackward(file, floor, end)) {
    if (closed.has(id) || chats.some((chat) => chat.id === id)) continue;
    if (!entries) closed.add(id);
    else if (chats.length < MAX_CHATS) chats.push({ id, entries });
  }
  return chats;
}

const cache = new Map<string, { transcriptId: string; size: number; chats: Chat[] }>();

/** 面板开着时会反复读，第二次起只看新增的部分。 */
export async function readSideChats(source: TranscriptFile): Promise<SideEntry[][]> {
  const path = typeof source === 'string' ? source : source.path;
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    const known = cache.get(path);
    const closed = new Set<string>();
    const grown = known?.transcriptId === transcriptId && size >= known.size;
    const chats = await openChats(file, grown ? known.size : Math.max(0, size - LOOKBACK_BYTES), size, closed);
    if (grown) {
      const newer = new Set([...closed, ...chats.map((chat) => chat.id)]);
      chats.push(...known.chats.filter((chat) => !newer.has(chat.id)).slice(0, Math.max(0, MAX_CHATS - chats.length)));
    }
    // 末尾可能是还没写完的一行，下次从这一行的开头再读
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    await file.read(tail, 0, tail.length, size - tail.length);
    const newline = tail.lastIndexOf(0x0a);
    cache.delete(path);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    if (newline >= 0) cache.set(path, { transcriptId, size: size - tail.length + newline + 1, chats });
    return chats.map((chat) => chat.entries);
  } finally {
    await file.close();
  }
}

const squash = (text: string | null) => text?.replace(/\s+/g, '') ?? null;
/** 屏幕上的提问折过行，空白和原文不同。 */
export const sameQuestion = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && squash(a) === squash(b);

/** 手机上问的那一句。answer 是在屏幕上看到过的回答：旧浮层的回答不写进记录，关掉就没有了。 */
export interface AskedSide { question: string; fresh: boolean; answer?: string }
export interface ShownSide { entries: SideEntry[]; answering: boolean; cut: boolean }

/**
 * 决定手机上显示哪个侧边对话。chats 是记录里的，最近更新的在前，是完整原文，优先用；
 * 屏幕上比它新的问答接在后面。开着几个时，屏幕上停着的不一定是最近的那个。
 */
export function showSide(chats: SideEntry[][], side: ScreenSide | null, { working = false, asked }: { working?: boolean; asked?: AskedSide } = {}): ShownSide {
  const latest = chats[0] ?? [];
  // 开头的提问滚出屏幕时，这一条无从核对
  const visible = (side?.entries ?? []).filter((e) => e.question !== null);
  const live = (from: number, before: SideEntry[]): ShownSide => ({
    entries: [...before, ...visible.slice(from).map((e) => ({ ...e, live: true as const }))],
    answering: side!.answering, cut: side!.cut && visible.at(-1)!.answer !== null,
  });
  // 刚问的还没进记录
  const pending = asked && !latest.some((e) => sameQuestion(e.question, asked.question)) ? asked : undefined;

  // 同样的话又问了一遍、还在等回答时，不能当成已经记录的那一条
  const waiting = (i: number) => side!.answering && i === visible.length - 1 && visible[i]!.answer === null;
  const matches = (chat: SideEntry[], from: number, count: number) => visible.slice(0, count).every((e, i) =>
    sameQuestion(e.question, chat[from + i]!.question) && !(waiting(i) && chat[from + i]!.answer !== null));
  let recorded = false;
  for (const chat of visible.length ? chats : []) {
    for (let from = 0; from + visible.length <= chat.length; from++) recorded ||= matches(chat, from, visible.length);
  }
  if (visible.length && !recorded) {
    for (const chat of chats) {
      for (let count = Math.min(visible.length - 1, chat.length); count > 0; count--) {
        if (matches(chat, chat.length - count, count)) return live(count, chat);
      }
    }
    // 记录里没有：要么刚开始，要么主对话还忙着没写
    const mine = pending ? visible.findIndex((e) => sameQuestion(e.question, pending.question)) : -1;
    // 接着问时，前面的问答可能已经滚出屏幕，用记录里的补上
    if (mine >= 0) return pending!.fresh ? live(0, []) : live(mine, latest);
    if (!pending && (side!.answering || working || !latest.length)) return live(0, []);
  }
  if (pending) {
    const entry = { question: pending.question, answer: pending.answer ?? null, live: true as const };
    return { entries: [...(pending.fresh ? [] : latest), entry], answering: pending.answer === undefined, cut: false };
  }
  // 连提问都滚出去了，又没有记录，就显示看得到的这一段
  if (side && !visible.length && !latest.length) {
    return { entries: side.entries.map((e) => ({ ...e, live: true as const })), answering: side.answering, cut: side.cut };
  }
  return { entries: latest, answering: false, cut: false };
}
