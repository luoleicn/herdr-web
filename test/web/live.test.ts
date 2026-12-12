// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createLive, type LiveState } from '../../src/web/live.js';

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  closedByClient = false;
  autoPong = true;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWS.instances.push(this);
  }
  send(s: string) {
    this.sent.push(s);
    if (this.autoPong && JSON.parse(s).type === 'ping') this.onmessage?.({ data: '{"type":"pong"}' });
  }
  close() {
    this.closedByClient = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function setVisibility(v: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

let states: LiveState[];
let live: ReturnType<typeof createLive> | null;

function make() {
  states = [];
  live = createLive({
    url: 'wss://example.com/herdr/api/live',
    onMessage: () => {},
    onState: (s) => states.push(s),
    doc: document,
    WebSocketImpl: FakeWS as unknown as typeof WebSocket,
  });
  return live;
}

const last = () => FakeWS.instances.at(-1)!;
const state = () => states.at(-1);

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.instances = [];
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  live?.close();
  live = null;
  vi.useRealTimers();
});

describe('live connection', () => {
  it('opens and replays watch', () => {
    const l = make();
    l.watch('w1:p1', false);
    last().open();
    expect(state()).toBe('open');
    expect(last().sent[0]).toBe('{"type":"watch","paneId":"w1:p1","terminal":false}');
    l.watch('w1:p1', true);
    expect(last().sent[1]).toBe('{"type":"watch","paneId":"w1:p1","terminal":true}');
  });

  it('reads the latest resume position on reconnect', () => {
    let position = 10;
    const l = make();
    last().open();
    l.watch('w1:p1', false, () => ({ after: position, transcriptId: 'same-file' }));
    expect(JSON.parse(last().sent.at(-1)!)).toMatchObject({ after: 10 });
    position = 20;
    last().serverClose(1006);
    vi.advanceTimersByTime(1000);
    last().open();
    expect(JSON.parse(last().sent[0]!)).toEqual({ type: 'watch', paneId: 'w1:p1', terminal: false, after: 20, transcriptId: 'same-file' });
  });

  it('hidden closes immediately', () => {
    make();
    last().open();
    setVisibility('hidden');
    expect(last().closedByClient).toBe(true);
    expect(state()).toBe('hidden');
    vi.advanceTimersByTime(120_000);
    expect(FakeWS.instances).toHaveLength(1);
  });

  it('visible reconnects within 1s', () => {
    const l = make();
    l.watch('w1:p2', true);
    last().open();
    setVisibility('hidden');
    setVisibility('visible');
    expect(FakeWS.instances).toHaveLength(2);
    last().open();
    expect(last().sent[0]).toBe('{"type":"watch","paneId":"w1:p2","terminal":true}');
  });

  it('idle pauses', () => {
    const l = make();
    last().open();
    vi.advanceTimersByTime(600_000);
    expect(last().closedByClient).toBe(true);
    expect(state()).toBe('paused');
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.instances).toHaveLength(1);
    l.resume();
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('touch while paused resumes', () => {
    const l = make();
    last().open();
    vi.advanceTimersByTime(600_000);
    expect(state()).toBe('paused');
    l.touch();
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('touch resets idle', () => {
    const l = make();
    last().open();
    vi.advanceTimersByTime(599_000);
    l.touch();
    vi.advanceTimersByTime(599_000);
    expect(state()).toBe('open');
  });

  it('4401 stops reconnecting', () => {
    make();
    last().open();
    last().serverClose(4401);
    expect(state()).toBe('unauthorized');
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.instances).toHaveLength(1);
  });

  it('backoff', () => {
    make();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const n = FakeWS.instances.length;
      last().serverClose(1006);
      expect(state()).toBe('offline');
      let waited = 0;
      while (FakeWS.instances.length === n && waited < 60_000) {
        vi.advanceTimersByTime(500);
        waited += 500;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('abandons a stalled handshake, backs off and pauses even if every attempt fails', () => {
    make();
    vi.advanceTimersByTime(12000);
    expect(state()).toBe('offline');
    expect(last().closedByClient).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(FakeWS.instances).toHaveLength(2);
    vi.advanceTimersByTime(600000);
    expect(state()).toBe('paused');
    const count = FakeWS.instances.length;
    vi.advanceTimersByTime(60000);
    expect(FakeWS.instances).toHaveLength(count);
  });

  it('reconnects on missing pong and cancels the timeout when hidden', () => {
    make();
    last().autoPong = false;
    last().open();
    vi.advanceTimersByTime(35000);
    expect(state()).toBe('offline');
    vi.advanceTimersByTime(1000);
    last().autoPong = false;
    last().open();
    vi.advanceTimersByTime(25000);
    setVisibility('hidden');
    vi.advanceTimersByTime(60000);
    expect(state()).toBe('hidden');
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('does not leave old pong deadlines behind if a second ping timer fires early', () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    try {
      make();
      last().autoPong = false;
      last().open();
      const tick = intervals.mock.calls.at(-1)![0] as () => void;
      tick();
      tick();
      last().onmessage?.({ data: '{"type":"pong"}' });
      vi.advanceTimersByTime(11000);
      expect(state()).toBe('open');
    } finally {
      intervals.mockRestore();
    }
  });

  it('reconnects with backoff when a delta cannot be applied', () => {
    live = createLive({ url: 'wss://example.com/', doc: document,
      onMessage: () => false, onState: (s) => states.push(s), WebSocketImpl: FakeWS as unknown as typeof WebSocket });
    last().open();
    last().onmessage?.({ data: '{"type":"agents_delta","changed":[]}' });
    expect(last().closedByClient).toBe(true);
    vi.advanceTimersByTime(999);
    expect(FakeWS.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('pings while open', () => {
    make();
    last().open();
    vi.advanceTimersByTime(25_000);
    expect(last().sent).toContain('{"type":"ping"}');
  });

  it('passes messages through', () => {
    const got: unknown[] = [];
    live = createLive({
      url: 'wss://x/herdr/api/live',
      onMessage: (m) => got.push(m),
      onState: () => {},
      doc: document,
      WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    });
    last().open();
    last().onmessage?.({ data: '{"type":"pong"}' });
    last().onmessage?.({ data: 'not json' });
    expect(got).toEqual([{ type: 'pong' }]);
  });
});
