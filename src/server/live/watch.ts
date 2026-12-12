import { createHash } from 'node:crypto';
import type WebSocket from 'ws';
import type { ScreenSnapshot, ServerMsg } from '../../shared/types.js';
import type { AgentService } from '../agents/service.js';
import type { TranscriptRef } from '../agents/locate.js';
import type { LiveDeps } from './hub.js';
import type { AgentFeed } from './feed.js';
import type { RawAgent } from '../herdr/types.js';
import { readActivity } from '../activity.js';
import { readScreen } from '../screen.js';
import { FORMATS } from '../transcripts/records.js';
import { readOpenedSince } from '../transcripts/delta.js';
import { openTranscript } from '../transcripts/file.js';
import { errorLog } from '../errlog.js';

const WATCH_CONCURRENCY = 4;

export interface Client {
  socket: WebSocket;
  delta: boolean;
  token: string | null;
  watch: Watch | null;
  alive: boolean;
  messages: number;
  messageWindow: number;
}

function sharedRead<T>(reads: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const existing = reads.get(key);
  if (existing) return existing;
  const pending = read();
  reads.set(key, pending);
  return pending;
}

interface WatchReads {
  resolve: Map<string, ReturnType<AgentService['resolve']>>;
  file: Map<string, ReturnType<typeof openTranscript>>;
  delta: Map<string, ReturnType<typeof readOpenedSince>>;
  activity: Map<string, ReturnType<typeof readActivity>>;
  screen: Map<string, Promise<{ snapshot: ScreenSnapshot; key: string }>>;
}

export interface Watch {
  paneId: string;
  terminal: boolean;
  viewport: boolean;
  end: number | null;
  transcriptId: string | null;
  chat: Extract<TranscriptRef, { path: string }> | null;
  checked: { size: number; mtimeMs: number } | null;
  chatBusy: boolean;
  screenKey: string | null;
  activityKey: string | null;
  seen: boolean;
}

export class WatchPoll {
  constructor(
    private readonly d: LiveDeps,
    private readonly clients: ReadonlySet<Client>,
    private readonly feed: AgentFeed,
    private readonly send: (client: Client, msg: ServerMsg) => void,
  ) {}

  async run(): Promise<void> {
    const clients = [...this.clients].filter((c) => c.watch);
    const reads: WatchReads = { resolve: new Map(), file: new Map(), delta: new Map(), activity: new Map(), screen: new Map() };
    for (let i = 0; i < clients.length; i += WATCH_CONCURRENCY) {
      try {
        await Promise.allSettled(clients.slice(i, i + WATCH_CONCURRENCY).map((c) => this.tickClient(c, reads)));
      } finally {
        // 一个批次内复用已验证的描述符，元数据与增量读取始终来自同一个文件。
        await Promise.allSettled([...reads.file.values()].map(async (opened) => (await opened).file.close()));
        reads.file.clear();
      }
    }
  }

  private statusOf(paneId: string): RawAgent['agent_status'] | null {
    return this.feed.agents.get(paneId)?.status ?? null;
  }

  private resetChat(client: Client, watch: Watch): void {
    watch.end = null;
    this.send(client, { type: 'chat_reset', paneId: watch.paneId });
  }

  private async tickChat(client: Client, watch: Watch, reads: WatchReads): Promise<void> {
    const after = watch.end;
    if (after === null || watch.chatBusy) return;
    watch.chatBusy = true;
    try {
      let ref = this.d.agents.cachedTranscript(watch.paneId);
      let cwd = this.feed.agents.get(watch.paneId)?.cwd;
      if (!watch.chat) {
        const target = await sharedRead(reads.resolve, watch.paneId, () => this.d.agents.resolve(watch.paneId));
        ref = target?.transcript;
        cwd = target?.raw.cwd ?? cwd;
      }
      if (client.watch !== watch) return;
      if ((!ref && this.feed.available && !this.statusOf(watch.paneId)) || (ref && !ref.format)) {
        this.resetChat(client, watch);
        return;
      }
      const current = ref?.format ? ref : watch.chat;
      if (!current) return;
      const fileKey = JSON.stringify([current.root, current.path]);
      const info = await sharedRead(reads.file, fileKey, () => openTranscript(current)).catch(() => null);
      if (client.watch !== watch) return;
      if (!info || (watch.transcriptId !== null && info.transcriptId !== watch.transcriptId)) {
        this.resetChat(client, watch);
        return;
      }
      watch.chat = current;
      watch.transcriptId = info.transcriptId;
      if (info.size === after) return;
      const { checked } = watch;
      if (checked?.size === info.size && checked.mtimeMs === info.mtimeMs) return;
      const images = cwd === undefined ? undefined : { paneId: watch.paneId, cwd, format: current.format, uploadRoot: this.d.config.paths.uploadDir };
      const deltaKey = JSON.stringify([current.format, fileKey, info.transcriptId, info.size, info.mtimeMs, after, images]);
      const delta = await sharedRead(reads.delta, deltaKey, () => readOpenedSince(info, FORMATS[current.format], after, info.transcriptId, images));
      if (client.watch !== watch) return;
      if (delta.reset) this.resetChat(client, watch);
      else {
        watch.checked = { size: info.size, mtimeMs: info.mtimeMs };
        watch.end = delta.end;
        if (delta.items.length > 0) this.send(client, { type: 'chat_upsert', paneId: watch.paneId, items: delta.items, end: delta.end });
      }
    } catch (err) {
      // 读取期间文件变化或 herdr 暂时不可用时，下次轮询重试
      (this.d.errorLog ?? errorLog).report('live chat', err);
    } finally {
      watch.chatBusy = false;
    }
  }

  private async tickView(c: Client, w: Watch, reads: WatchReads): Promise<void> {
    const status = this.statusOf(w.paneId);
    if (!w.terminal && status === 'working') {
      const activity = await sharedRead(reads.activity, w.paneId, () => readActivity(this.d.herdr, w.paneId)).catch(() => null);
      const key = activity ? JSON.stringify(activity) : null;
      if (activity && c.watch === w && key !== w.activityKey) {
        w.activityKey = key;
        this.send(c, { type: 'activity', paneId: w.paneId, activity });
      }
    } else if (w.activityKey !== null) {
      w.activityKey = null;
      this.send(c, { type: 'activity', paneId: w.paneId, activity: null });
    }
    if (status && (w.terminal || status === 'blocked')) {
      const raw = { pane_id: w.paneId, agent_status: status } as RawAgent;
      const frame = await sharedRead(reads.screen, `${w.paneId}|${status}|${w.viewport}`, async () => {
        const snapshot = await readScreen(this.d.herdr, raw, w.viewport);
        // Herdr can redraw a menu without changing the pane revision.
        const digest = createHash('sha256').update(snapshot.text).digest('base64url');
        const key = `${snapshot.revision}|${status}|${digest}|${JSON.stringify(snapshot.dialog)}`;
        return { snapshot, key };
      }).catch(() => null);
      if (frame && c.watch === w && frame.key !== w.screenKey) {
        w.screenKey = frame.key;
        this.send(c, { type: 'screen', snapshot: frame.snapshot });
      }
    }
  }

  private async tickClient(c: Client, reads: WatchReads): Promise<void> {
    const watch = c.watch;
    if (!watch || !this.clients.has(c)) return;
    if (!watch.seen && this.statusOf(watch.paneId)) {
      watch.seen = true;
      try { this.d.agents.markSeen(watch.paneId); } catch { /* Read receipts must not interrupt live updates. */ }
    }
    await Promise.allSettled([this.tickChat(c, watch, reads), this.tickView(c, watch, reads)]);
  }
}
