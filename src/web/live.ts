// 实时连接：页面在前台且在用时才连；进后台立即断；10 分钟不动就暂停；断线按退避重连。
import type { ChatCursor, ClientMsg, ServerMsg } from '../shared/types';

export type LiveState = 'connecting' | 'open' | 'offline' | 'paused' | 'hidden' | 'unauthorized';

export interface LiveOptions {
  url: string;
  onMessage(m: ServerMsg): void;
  onState(s: LiveState): void;
  idleMs?: number;
  doc?: Document;
  WebSocketImpl?: typeof WebSocket;
}

export interface LiveHandle {
  watch(paneId: string | null, terminal: boolean, cursor?: () => ChatCursor | null, viewport?: boolean): void;
  touch(): void;
  resume(): void;
  close(): void;
}

const BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];
const PING_MS = 25_000;

export function createLive(o: LiveOptions): LiveHandle {
  const doc = o.doc ?? document;
  const WS = o.WebSocketImpl ?? WebSocket;
  const idleMs = o.idleMs ?? 600_000;

  let ws: WebSocket | null = null;
  let state: LiveState | null = null;
  let subscription: { paneId: string | null; terminal: boolean; cursor?: () => ChatCursor | null; viewport?: boolean } | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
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
    const { paneId, terminal, cursor, viewport } = subscription;
    send({ type: 'watch', paneId, terminal, ...(viewport ? { viewport: true } : {}), ...cursor?.() });
  }

  function clearTimers() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (pingTimer) clearInterval(pingTimer);
    reconnectTimer = idleTimer = pingTimer = null;
  }

  /** 主动断开：不触发重连。 */
  function drop(next: LiveState) {
    clearTimers();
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

  function connect() {
    if (closed) return;
    clearTimers();
    setState('connecting');
    const s = new WS(o.url);
    ws = s;
    s.onopen = () => {
      setState('open');
      sendWatch();
      armIdle();
      pingTimer = setInterval(() => send({ type: 'ping' }), PING_MS);
    };
    s.onmessage = (ev: MessageEvent) => {
      try {
        const message = JSON.parse(String(ev.data)) as ServerMsg;
        if (message.type === 'agents') attempt = 0;
        o.onMessage(message);
      } catch {
        // 忽略无法解析的消息
      }
    };
    s.onclose = (ev: CloseEvent) => {
      if (ws !== s) return;
      ws = null;
      clearTimers();
      if (ev.code === 4401) {
        setState('unauthorized');
        return;
      }
      setState('offline');
      const delay = BACKOFF[Math.min(attempt, BACKOFF.length - 1)]!;
      attempt++;
      reconnectTimer = setTimeout(connect, delay);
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
    watch(paneId, terminal, cursor, viewport) {
      subscription = { paneId, terminal, cursor, viewport };
      sendWatch();
    },
    touch() {
      if (state === 'open') armIdle();
      else if (state === 'paused') {
        attempt = 0;
        connect();
      }
    },
    resume() {
      if (state === 'paused' || state === 'offline') {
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
