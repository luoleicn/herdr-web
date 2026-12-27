// 实时连接：页面在前台且在用时才连；进后台立即断；10 分钟不动就暂停；断线按退避重连。
import type { ClientMsg, ServerMsg, WatchState } from '../shared/types';

export type LiveState = 'connecting' | 'open' | 'offline' | 'paused' | 'hidden' | 'unauthorized';

export interface LiveOptions {
  url: string;
  /** 返回 false 表示本地快照失效，需要重连。 */
  onMessage(m: ServerMsg): boolean | void;
  onState(s: LiveState): void;
  idleMs?: number;
  doc?: Document;
  WebSocketImpl?: typeof WebSocket;
}

export interface LiveHandle {
  /** shown 在每次（重新）连接时调用，给出当时的读取位置和页面。 */
  watch(paneId: string | null, terminal: boolean, shown?: () => WatchState, viewport?: boolean): void;
  touch(): void;
  resume(): void;
  close(): void;
}

const BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];
const PING_MS = 25_000;
const CONNECT_MS = 12_000;
const PONG_MS = 10_000;

export function createLive(o: LiveOptions): LiveHandle {
  const doc = o.doc ?? document;
  const WS = o.WebSocketImpl ?? WebSocket;
  const idleMs = o.idleMs ?? 600_000;

  let ws: WebSocket | null = null;
  let state: LiveState | null = null;
  let subscription: { paneId: string | null; terminal: boolean; shown?: () => WatchState; viewport?: boolean } | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const setState = (s: LiveState) => {
    if (s !== state) {
      state = s;
      o.onState(s);
    }
  };

  const send = (m: ClientMsg) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
  };

  function sendWatch() {
    if (!subscription || ws?.readyState !== 1) return;
    const { paneId, terminal, shown, viewport } = subscription;
    send({ type: 'watch', paneId, terminal, ...(viewport ? { viewport: true } : {}), ...shown?.() });
  }

  function clearConnectionTimers() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (deadline) clearTimeout(deadline);
    if (pingTimer) clearInterval(pingTimer);
    reconnectTimer = deadline = pingTimer = null;
  }

  /** 主动断开：不触发重连。 */
  function drop(next: LiveState) {
    clearConnectionTimers();
    if (next !== 'offline' && idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const s = ws;
    ws = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      s.close();
    }
    setState(next);
  }

  function armIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => drop('paused'), idleMs);
  }

  function retry(s: WebSocket) {
    if (ws !== s || closed) return;
    drop('offline');
    const delay = BACKOFF[Math.min(attempt++, BACKOFF.length - 1)]!;
    reconnectTimer = setTimeout(connect, delay);
  }

  function connect() {
    if (closed || doc.visibilityState === 'hidden') return;
    clearConnectionTimers();
    // 自动重试与握手成功都不算用户操作，离线时也要按时暂停。
    if (!idleTimer) armIdle();
    setState('connecting');
    const s = new WS(o.url);
    ws = s;
    deadline = setTimeout(() => retry(s), CONNECT_MS);
    s.onopen = () => {
      if (deadline) clearTimeout(deadline);
      deadline = null;
      setState('open');
      sendWatch();
      pingTimer = setInterval(() => {
        // 休眠恢复时定时器可能一起就绪。保留未完成的心跳及其原始超时。
        if (ws !== s || deadline !== null) return;
        deadline = setTimeout(() => retry(s), PONG_MS);
        send({ type: 'ping' });
      }, PING_MS);
    };
    s.onmessage = (ev: MessageEvent) => {
      try {
        const message = JSON.parse(String(ev.data)) as ServerMsg;
        if (message.type === 'agents') attempt = 0;
        if (message.type === 'pong' && deadline) {
          clearTimeout(deadline);
          deadline = null;
        }
        if (o.onMessage(message) === false) retry(s);
      } catch {
        // 忽略无法解析的消息
      }
    };
    s.onclose = (ev: CloseEvent) => {
      if (ws !== s) return;
      if (ev.code === 4401) drop('unauthorized');
      else retry(s);
    };
  }

  const onVisibility = () => {
    if (closed || state === 'unauthorized') return;
    if (doc.visibilityState === 'hidden') drop('hidden');
    else if (state === 'hidden') connect();
  };
  doc.addEventListener('visibilitychange', onVisibility);

  if (doc.visibilityState === 'hidden') setState('hidden');
  else connect();

  return {
    watch(paneId, terminal, shown, viewport) {
      subscription = { paneId, terminal, shown, viewport };
      sendWatch();
    },
    touch() {
      if (state === 'open' || state === 'offline' || state === 'connecting') armIdle();
      else if (state === 'paused') {
        attempt = 0;
        connect();
      }
    },
    resume() {
      if (state === 'paused' || state === 'offline') {
        armIdle();
        attempt = 0;
        connect();
      }
    },
    close() {
      closed = true;
      doc.removeEventListener('visibilitychange', onVisibility);
      drop('hidden');
    },
  };
}
