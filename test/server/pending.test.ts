import { describe, it, expect } from 'vitest';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTranscript } from '../../src/server/transcripts/file.js';
import { isClaudePromptRecord, isClaudeTurnStart, parseClaudeRecords } from '../../src/server/transcripts/claude.js';
import { readTurn } from '../../src/server/transcripts/turn.js';
import { FORMATS } from '../../src/server/transcripts/records.js';
import { readChanges } from '../../src/server/transcripts/changes.js';
import { attachmentView } from '../../src/server/transcripts/images.js';
import {
  CLAUDE_QUEUE_INITIAL_BYTES,
  ClaudeQueueReader,
  foldClaudeQueueRecords,
  stripPendingAttachments,
} from '../../src/server/pending/claude-log.js';
import { parseAgyPendingInputs } from '../../src/server/pending/agy-screen.js';
import { parseCodexPendingInputs } from '../../src/server/pending/codex-screen.js';
import {
  IDLE_GRACE_MS,
  MAX_PENDING_SESSIONS,
  MAX_VISIBLE_ITEMS,
  MAX_WIRE_BYTES,
  PendingInputTracker,
  SUBMITTED_GRACE_MS,
  SUBMITTED_TTL_MS,
  type PendingInputsMsg,
} from '../../src/server/pending/tracker.js';
import { edit, prompt, reply, toolResult, toolUse } from '../helpers/claudeGen.js';

const UPLOAD_ROOT = '/tmp/synthetic-uploads';
const UPLOAD_IMG = `${UPLOAD_ROOT}/0123456789abcdef01234567/diagram.png`;
const UPLOAD_DOC = `${UPLOAD_ROOT}/fedcba9876543210fedcba98/notes.txt`;

function queueOp(operation: 'enqueue' | 'dequeue' | 'remove', content?: string, timestamp = '2026-01-01T00:00:00.000Z') {
  return JSON.stringify({
    type: 'queue-operation',
    operation,
    timestamp,
    sessionId: 'sess-synthetic',
    ...(content !== undefined ? { content } : {}),
    ...(operation === 'remove' ? { reason: 'absorbed_mid_turn' } : {}),
  });
}

function midTurnAttachment(promptText: string, opts?: { kind?: string; commandMode?: string; humanTurn?: boolean; sidechain?: boolean }) {
  return {
    type: 'attachment',
    isSidechain: opts?.sidechain ?? false,
    uuid: 'att-uuid-1',
    timestamp: '2026-01-01T00:01:00.000Z',
    attachment: {
      type: 'queued_command',
      prompt: promptText,
      commandMode: opts?.commandMode ?? 'prompt',
      ...(opts?.kind !== undefined ? { origin: { kind: opts.kind } } : { origin: { kind: 'human' } }),
      ...(opts?.humanTurn !== undefined ? { humanTurn: opts.humanTurn } : {}),
    },
  };
}

describe('Claude mid-turn queued_command parsing', () => {
  it('parses human mid-turn queued_command as a midTurn user item without breaking turn boundaries', async () => {
    const mid = midTurnAttachment('顺便也检查一下错误处理');
    const notif = midTurnAttachment('<task-notification>bg done</task-notification>', { kind: 'task-notification', commandMode: 'task-notification' });
    const peer = midTurnAttachment('<agent-message>hello</agent-message>', { kind: 'peer' });
    const side = midTurnAttachment('sidechain prompt', { sidechain: true });

    expect(isClaudePromptRecord(mid)).toBe(false);
    expect(isClaudeTurnStart(mid)).toBe(false);

    const parsed = parseClaudeRecords([mid, notif, peer, side], [10, 20, 30, 40]);
    expect(parsed).toEqual([
      { kind: 'user', id: 'att-uuid-1', ts: Date.parse('2026-01-01T00:01:00.000Z'), text: '顺便也检查一下错误处理', midTurn: true },
    ]);

    // 附件视图也会自动剥离 mid-turn 补充消息里的工作站上传路径
    const view = attachmentView({ paneId: 'w1:p1', cwd: '/repo/p', format: 'claude', transcriptId: 't1', uploadRoot: UPLOAD_ROOT })!;
    const withAtt = parseClaudeRecords([midTurnAttachment(`看下这张图\n\n附件：${UPLOAD_IMG}`)], [100]).map(view);
    expect(withAtt).toMatchObject([{ kind: 'user', text: '看下这张图', midTurn: true, images: [{ label: 'diagram.png', attachment: true }] }]);

    // 不影响 readTurn 步数统计和 readChanges 本轮改动聚合
    const dir = mkdtempSync(join(tmpdir(), 'hw-midturn-'));
    const file = join(dir, 'sess.jsonl');
    writeFileSync(file, [
      prompt('修改配置'),
      ...edit('t1', '/repo/p/a.ts', ['-old', '+new']),
      JSON.stringify(mid),
      ...edit('t2', '/repo/p/b.ts', ['-foo', '+bar']),
    ].join('\n') + '\n');

    const turn = await readTurn(file, FORMATS.claude);
    expect(turn.steps).toBe(2);

    const changes = await readChanges(file, 'claude', { cwd: '/repo/p', home: '/home/tester' });
    expect(changes.files).toBe(2);
  });
});

describe('Claude queue-operation folding and incremental reader', () => {
  it('folds enqueue/dequeue/remove in file offset order while keeping hidden notifications in FIFO slots', () => {
    const records = [
      { offset: 10, next: 50, value: JSON.parse(queueOp('enqueue', '<task-notification>subtask ok</task-notification>', '2026-01-01T00:00:10.000Z')) },
      { offset: 50, next: 90, value: JSON.parse(queueOp('enqueue', '第一条真实消息', '2026-01-01T00:00:05.000Z')) },
      { offset: 90, next: 130, value: JSON.parse(queueOp('enqueue', '<agent-message>peer ping</agent-message>')) },
      { offset: 130, next: 170, value: JSON.parse(queueOp('enqueue', '第一条真实消息')) },
      // 出队队头的内部通知，不能误弹用户消息
      { offset: 170, next: 210, value: JSON.parse(queueOp('dequeue')) },
      // remove 只移除匹配的第一条相同内容，保留第二条
      { offset: 210, next: 260, value: JSON.parse(queueOp('remove', '第一条真实消息')) },
    ];
    const folded = foldClaudeQueueRecords(records, [], { collectConsumed: true });
    expect(folded.underflow).toBe(0);
    expect(folded.slots.filter((s) => s.visible).map((s) => s.text)).toEqual(['第一条真实消息']);
    expect(folded.slots.length).toBe(2); // <agent-message> + 第二条真实消息
    expect(folded.consumed).toEqual([{ text: '第一条真实消息', attachments: undefined }]);
  });

  it('strips mobile upload paths and extracts attachment metadata', () => {
    const cleaned = stripPendingAttachments(`看看这两个\n\n附件：${UPLOAD_IMG}\nAttachment: ${UPLOAD_DOC}`, UPLOAD_ROOT);
    expect(cleaned.text).toBe('看看这两个');
    expect(cleaned.attachments).toEqual([
      { kind: 'image', name: 'diagram.png' },
      { kind: 'file', name: 'notes.txt' },
    ]);
    expect(cleaned.text).not.toContain(UPLOAD_ROOT);
  });

  it('reads incrementally, handles truncation/reset, and avoids double-consuming duplicate prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-cqueue-'));
    const file = join(dir, 'sess.jsonl');
    writeFileSync(file, [
      prompt('主任务'),
      toolUse('t1', 'npm test'),
      queueOp('enqueue', '继续'),
      queueOp('enqueue', '继续'),
    ].join('\n') + '\n');

    const reader = new ClaudeQueueReader();
    let opened = await openTranscript(file);
    try {
      const r1 = await reader.read('w1:p1', opened, UPLOAD_ROOT);
      expect(r1.observation.state).toBe('known');
      if (r1.observation.state !== 'unknown') {
        expect(r1.observation.items.map((i) => i.text)).toEqual(['继续', '继续']);
      }
      // 文件未变时直接命中缓存
      const r1Cached = await reader.read('w1:p1', opened, UPLOAD_ROOT);
      expect(r1Cached.consumed).toEqual([]);
      expect(r1Cached.observation).toEqual(r1.observation);
    } finally {
      await opened.file.close();
    }

    // 追加一次 dequeue + 对应的 user 记录：只应消费 1 次，不影响第二条相同的「继续」
    appendFileSync(file, [
      queueOp('dequeue'),
      prompt('继续'),
    ].join('\n') + '\n');

    opened = await openTranscript(file);
    try {
      const r2 = await reader.read('w1:p1', opened, UPLOAD_ROOT);
      expect(r2.observation.state).toBe('known');
      if (r2.observation.state !== 'unknown') {
        expect(r2.observation.items.map((i) => i.text)).toEqual(['继续']);
      }
      expect(r2.consumed).toHaveLength(1);
      expect(r2.consumed[0]!.text).toBe('继续');
    } finally {
      await opened.file.close();
    }

    // 文件截断重置后重新回扫
    writeFileSync(file, [prompt('新一轮'), queueOp('enqueue', '新排队项')].join('\n') + '\n');
    opened = await openTranscript(file);
    try {
      const r3 = await reader.read('w1:p1', opened, UPLOAD_ROOT);
      expect(r3.observation.state).toBe('known');
      if (r3.observation.state !== 'unknown') {
        expect(r3.observation.items.map((i) => i.text)).toEqual(['新排队项']);
      }
    } finally {
      await opened.file.close();
    }
  });

  it('expands initial scan up to 1 MiB when queue-operation sits beyond 256 KiB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-cexpand-'));
    const file = join(dir, 'big.jsonl');
    const pad = 'x'.repeat(20_000);
    const lines = [
      prompt('大任务开始'),
      queueOp('enqueue', '很久前排队的指令'),
    ];
    for (let i = 0; i < 16; i++) {
      lines.push(toolUse(`t${i}`, `step ${i}`));
      lines.push(toolResult(`t${i}`, pad));
    }
    const content = lines.join('\n') + '\n';
    expect(Buffer.byteLength(content)).toBeGreaterThan(CLAUDE_QUEUE_INITIAL_BYTES);
    writeFileSync(file, content);

    const reader = new ClaudeQueueReader();
    const opened = await openTranscript(file);
    try {
      const res = await reader.read('w1:p1', opened);
      expect(res.observation.state).toBe('known');
      if (res.observation.state !== 'unknown') {
        expect(res.observation.items.map((i) => i.text)).toEqual(['很久前排队的指令']);
      }
    } finally {
      await opened.file.close();
    }
  });
});

describe('Codex screen pending input parser', () => {
  it('parses both steer and queued follow-up sections with multi-line wrapping and ellipsis truncation', () => {
    const screen = [
      '• Working (14s • esc to interrupt)',
      '',
      '  • Messages to be submitted after next tool call',
      '    ↳ also check edge cases',
      '      in auth.ts',
      '      …',
      '',
      '  • Queued follow-up inputs',
      '    ↳ next refactor upload store',
      '      and add unit tests',
      '    ↳ then run full verification…',
      '    Alt+↑ edit last queued message',
      '',
      '› Ask Codex to do anything',
      '  gpt-5.4 high · 95% left · ~/project',
    ].join('\n');

    const obs = parseCodexPendingInputs(screen);
    expect(obs).toEqual({
      state: 'known',
      items: [
        { text: 'also check edge cases in auth.ts…', truncated: true, mode: 'steer' },
        { text: 'next refactor upload store and add unit tests', mode: 'queue' },
        { text: 'then run full verification…', truncated: true, mode: 'queue' },
      ],
    });
  });

  it('recognizes end-of-turn queue header and strips workstation upload paths even when truncated', () => {
    const screen = [
      '• Working (8s • esc to interrupt)',
      '',
      '  • Messages to be submitted at end of turn',
      `    ↳ 看看这个文件 附件：${UPLOAD_IMG}`,
      `    ↳ 还有半截路径 附件：${UPLOAD_ROOT.slice(0, 12)}…`,
      '',
      '› ',
      '  gpt-5.4 · 90% left',
    ].join('\n');

    const obs = parseCodexPendingInputs(screen, { uploadRoot: UPLOAD_ROOT });
    expect(obs.state).toBe('known');
    if (obs.state !== 'unknown') {
      expect(obs.items).toEqual([
        { text: '看看这个文件', mode: 'queue', attachments: [{ kind: 'image', name: 'diagram.png' }] },
        { text: '还有半截路径…', truncated: true, mode: 'queue' },
      ]);
      expect(JSON.stringify(obs)).not.toContain('/tmp/synthetic');
    }
  });

  it('supports legacy arrow list with edit hint and ignores fake markdown/hook output above status line', () => {
    const legacy = [
      '• Working (4s • esc to interrupt)',
      '',
      '  ↳ first queued task',
      '  ↳ second queued task',
      '  Alt+↑ to edit previous message',
      '',
      '› Ask a follow-up question',
    ].join('\n');
    expect(parseCodexPendingInputs(legacy)).toEqual({
      state: 'known',
      items: [
        { text: 'first queued task', mode: 'queue' },
        { text: 'second queued task', mode: 'queue' },
      ],
    });

    const falsePositive = [
      '  • Queued follow-up inputs',
      '    ↳ fake example inside assistant answer',
      '',
      '• Working (6s • esc to interrupt)',
      '',
      '› Ask Codex to do anything',
      '  gpt-5.4 · 92% left',
    ].join('\n');
    expect(parseCodexPendingInputs(falsePositive)).toEqual({ state: 'known', items: [] });

    const hookLine = [
      '  ↳ Hook · pre-commit completed',
      '› Ask Codex to do anything',
    ].join('\n');
    expect(parseCodexPendingInputs(hookLine)).toEqual({ state: 'known', items: [] });
  });

  it('returns unknown when composer is obscured by a menu, dialog, or truncated empty read', () => {
    const modelMenu = [
      'Select Model and Effort',
      '› 1. gpt-5.4',
      '  2. gpt-5.3',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(parseCodexPendingInputs(modelMenu)).toEqual({ state: 'unknown' });

    const dialog = [
      'Run shell command?',
      '1. Yes',
      '2. No',
    ].join('\n');
    expect(parseCodexPendingInputs(dialog)).toEqual({ state: 'unknown' });

    const cleanScreen = [
      '• Working (3s • esc to interrupt)',
      '',
      '› Ask Codex to do anything',
    ].join('\n');
    expect(parseCodexPendingInputs(cleanScreen, { truncated: true })).toEqual({ state: 'unknown' });
    expect(parseCodexPendingInputs(cleanScreen, { truncated: false })).toEqual({ state: 'known', items: [] });
  });
});

describe('AGY screen pending input parser', () => {
  const RULE = '─'.repeat(70);

  it('parses AGY queued entries above the sandwiched composer and strips send-immediately hints and upload paths', () => {
    const screen = [
      '○ Running (sleep 10) (ctrl+o to expand)',
      '⢿  Running command... 1s',
      '▸ 第一条排队消息',
      '  续行内容',
      `▸ 第二条带图 附件：${UPLOAD_IMG} (alt+m to send immediately)`,
      RULE,
      '> ',
      RULE,
      'Model X · ~/project · main · 3% used',
    ].join('\n');

    const obs = parseAgyPendingInputs(screen, { uploadRoot: UPLOAD_ROOT });
    expect(obs).toEqual({
      state: 'known',
      items: [
        { text: '第一条排队消息 续行内容', mode: 'unknown' },
        { text: '第二条带图', mode: 'unknown', attachments: [{ kind: 'image', name: 'diagram.png' }] },
      ],
    });
    expect(JSON.stringify(obs)).not.toContain(UPLOAD_ROOT);
  });

  it('returns known empty when working without queued lines and ignores ▸ bullets above the spinner', () => {
    const screen = [
      '▸ assistant bullet inside previous reply',
      '● Explored 1 file',
      '⣯  Thinking... 2s',
      RULE,
      '>',
      RULE,
      'Model X · ~/project · main · 10% used',
    ].join('\n');

    expect(parseAgyPendingInputs(screen)).toEqual({ state: 'known', items: [] });
    expect(parseAgyPendingInputs(screen, { truncated: true })).toEqual({ state: 'unknown' });
  });

  it('ignores collapsed thought rows (▸ Thought for ...) when no spinner or queue hint is present', () => {
    const collapsedThought = [
      '▸ Thought for 6s, 562 tokens',
      RULE,
      '>',
      RULE,
      'Model X · ~/project · main · 10% used',
    ].join('\n');
    expect(parseAgyPendingInputs(collapsedThought)).toEqual({ state: 'known', items: [] });

    const orphanBullet = [
      '▸ unrelated collapsed section',
      RULE,
      '>',
      RULE,
      'Model X · ~/project · main · 10% used',
    ].join('\n');
    expect(parseAgyPendingInputs(orphanBullet)).toEqual({ state: 'known', items: [] });
  });

  it('returns unknown when composer is missing or obscured by an approval dialog', () => {
    const dialog = [
      'Allow running command?',
      '1. Yes',
      '2. No',
    ].join('\n');
    expect(parseAgyPendingInputs(dialog)).toEqual({ state: 'unknown' });
    expect(parseAgyPendingInputs('just plain output without rules')).toEqual({ state: 'unknown' });
  });
});

describe('PendingInputTracker', () => {
  it('preserves duplicate prompts 1-to-1, handles submit/poll races, and enriches truncated Codex items', () => {
    let now = 10_000;
    const emitted: PendingInputsMsg[] = [];
    const tracker = new PendingInputTracker({ now: () => now });
    tracker.subscribe((_pane, msg) => emitted.push(msg));

    tracker.syncScope('p1', { scopeKey: 's1', agent: 'codex', status: 'working' });
    // 桌面先排了第一条「继续」
    const t0 = tracker.beginRead('p1')!;
    tracker.applyObservation('p1', t0, { state: 'known', items: [{ text: '继续', mode: 'queue' }] });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);

    // 手机再发第二条相同的「继续」：不能被已存在的桌面项误吞
    now += 500;
    tracker.recordSubmitted('p1', { scopeKey: 's1', agent: 'codex', opKey: 'd1:op1', text: '继续', startedAt: now });
    expect(tracker.snapshot('p1').pending?.items.map((i) => [i.text, i.state])).toEqual([
      ['继续', 'observed'],
      ['继续', 'submitted'],
    ]);

    // 下一帧屏幕观测到两条「继续」：第二条确认并转正 submitted
    now += 500;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, {
      state: 'known',
      items: [
        { text: '继续', mode: 'queue' },
        { text: '继续', mode: 'queue' },
      ],
    });
    expect(tracker.snapshot('p1').pending?.items.map((i) => [i.text, i.state])).toEqual([
      ['继续', 'observed'],
      ['继续', 'observed'],
    ]);

    // 手机再发一条带附件的长消息，随后 Codex 屏幕截断展示 -> 用 submitted 补全并在后续帧保持
    now += 500;
    const longText = '请把认证模块里的会话超时与重试逻辑都整理成单独的函数并补测试';
    tracker.recordSubmitted('p1', {
      scopeKey: 's1',
      agent: 'codex',
      opKey: 'd1:op2',
      text: longText,
      attachments: [{ kind: 'image', name: 'shot.png' }],
      startedAt: now,
    });
    now += 300;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, {
      state: 'known',
      items: [
        { text: '继续', mode: 'queue' },
        { text: '继续', mode: 'queue' },
        { text: '请把认证模块里的会话超时…', truncated: true, mode: 'steer' },
      ],
    });
    const afterConfirm = tracker.snapshot('p1').pending!.items;
    expect(afterConfirm[2]).toMatchObject({
      text: longText,
      mode: 'steer',
      state: 'observed',
      attachments: [{ kind: 'image', name: 'shot.png' }],
    });
    const stableId = afterConfirm[2]!.id;

    // 再来一帧相同的截断屏幕输出，富文本、附件与 id 均保持不变
    now += 1000;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, {
      state: 'known',
      items: [
        { text: '继续', mode: 'queue' },
        { text: '继续', mode: 'queue' },
        { text: '请把认证模块里的会话超时…', truncated: true, mode: 'steer' },
      ],
    });
    expect(tracker.snapshot('p1').pending!.items[2]).toMatchObject({
      id: stableId,
      text: longText,
      attachments: [{ kind: 'image', name: 'shot.png' }],
    });
  });

  it('prevents phantom duplicates when poll observes or consumes before recordSubmitted returns', () => {
    let now = 20_000;
    const tracker = new PendingInputTracker({ now: () => now });
    tracker.syncScope('p1', { scopeKey: 's1', agent: 'claude', status: 'working' });

    const submitStart = now;
    now += 40;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, {
      state: 'known',
      items: [{ key: 'claude:100', text: '快发消息', mode: 'unknown' }],
    });
    now += 40;
    tracker.recordSubmitted('p1', { scopeKey: 's1', agent: 'claude', opKey: 'd1:op-fast', text: '快发消息', startedAt: submitStart });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);
    expect(tracker.snapshot('p1').pending?.items[0]!.state).toBe('observed');

    // 另一条在 HTTP 返回前已被直接吸收出队
    now += 100;
    const fastConsumeStart = now;
    now += 30;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, { state: 'known', items: [] }, [{ text: '秒吸收' }]);
    now += 30;
    tracker.recordSubmitted('p1', { scopeKey: 's1', agent: 'claude', opKey: 'd1:op-gone', text: '秒吸收', startedAt: fastConsumeStart });
    expect(tracker.snapshot('p1').pending).toBeNull();
  });

  it('clears unconfirmed submitted after 2s grace + 2 empty known observations or 15s hard TTL', () => {
    let now = 30_000;
    const tracker = new PendingInputTracker({ now: () => now });
    tracker.recordSubmitted('p1', { scopeKey: 's1', agent: 'codex', opKey: 'd1:o1', text: '可能被桌面取消' });

    // 2 秒宽限内空观测不清理
    now += 1000;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, { state: 'known', items: [] });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);

    // 过 2 秒宽限后第 1 次空观测仍保留，第 2 次清空
    now += SUBMITTED_GRACE_MS;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, { state: 'known', items: [] });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);
    now += 1000;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, { state: 'known', items: [] });
    expect(tracker.snapshot('p1').pending).toBeNull();

    // 一直 unknown 时由 15 秒硬 TTL 兜底清理
    tracker.recordSubmitted('p1', { scopeKey: 's1', agent: 'codex', opKey: 'd1:o2', text: '一直被遮挡' });
    now += 5000;
    tracker.applyObservation('p1', tracker.beginRead('p1')!, { state: 'unknown' });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);
    now += SUBMITTED_TTL_MS;
    expect(tracker.snapshot('p1').pending).toBeNull();
  });

  it('retains queue on blocked, keeps 3s grace on done/idle, and rejects stale reads after scope switch', () => {
    let now = 40_000;
    const tracker = new PendingInputTracker({ now: () => now });
    tracker.syncScope('p1', { scopeKey: 's1', agent: 'claude', status: 'working', transcriptId: 't1' });
    const staleToken = tracker.beginRead('p1')!;
    tracker.applyObservation('p1', staleToken, { state: 'known', items: [{ key: 'claude:1', text: '待处理', mode: 'unknown' }] });

    // working -> blocked 保留队列
    now += 1000;
    tracker.syncScope('p1', { scopeKey: 's1', agent: 'claude', status: 'blocked', transcriptId: 't1' });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);

    // blocked -> done 保留 3 秒宽限，超时清空
    now += 1000;
    tracker.syncScope('p1', { scopeKey: 's1', agent: 'claude', status: 'done', transcriptId: 't1' });
    now += IDLE_GRACE_MS - 500;
    tracker.syncScope('p1', { scopeKey: 's1', agent: 'claude', status: 'done', transcriptId: 't1' });
    expect(tracker.snapshot('p1').pending?.items).toHaveLength(1);
    now += 600;
    tracker.syncScope('p1', { scopeKey: 's1', agent: 'claude', status: 'done', transcriptId: 't1' });
    expect(tracker.snapshot('p1').pending).toBeNull();

    // 切换会话后旧 token 的异步回写被丢弃
    tracker.syncScope('p1', { scopeKey: 's2', agent: 'claude', status: 'working', transcriptId: 't2' });
    tracker.applyObservation('p1', staleToken, { state: 'known', items: [{ key: 'claude:2', text: '旧会话幽灵', mode: 'unknown' }] });
    expect(tracker.snapshot('p1').pending).toBeNull();
  });

  it('enforces session LRU, visible item count, emoji code-point clipping, and 8 KiB wire cap', () => {
    const tracker = new PendingInputTracker();
    for (let i = 0; i < MAX_PENDING_SESSIONS + 5; i++) {
      const pane = `w1:p${i}`;
      tracker.syncScope(pane, { scopeKey: `s${i}`, agent: 'claude', status: 'working' });
    }
    expect(tracker.trackedPaneIds()).toHaveLength(MAX_PENDING_SESSIONS);

    const pane = 'w1:p-big';
    tracker.syncScope(pane, { scopeKey: 's-big', agent: 'claude', status: 'working' });
    const emojiText = '🧪'.repeat(300);
    const items = Array.from({ length: 12 }, (_, idx) => ({
      key: `claude:${idx}`,
      text: idx === 0 ? emojiText : `第 ${idx} 条待处理任务 ${'测'.repeat(300)}`,
      mode: 'unknown' as const,
      attachments: Array.from({ length: 6 }, (_, a) => ({ kind: 'file' as const, name: `file-${a}.txt` })),
    }));
    tracker.applyObservation(pane, tracker.beginRead(pane)!, { state: 'partial', items });

    const snap = tracker.snapshot(pane).pending!;
    expect(snap.items.length).toBeLessThanOrEqual(MAX_VISIBLE_ITEMS);
    expect((snap.more ?? 0) + snap.items.length).toBe(12);
    expect(snap.partial).toBe(true);
    expect([...snap.items[0]!.text]).toHaveLength(240);
    expect(snap.items[0]!.truncated).toBe(true);
    expect(snap.items[0]!.attachments).toHaveLength(4);
    expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(MAX_WIRE_BYTES);
  });
});
