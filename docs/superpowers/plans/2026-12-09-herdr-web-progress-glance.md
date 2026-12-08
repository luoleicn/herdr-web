# 进度一览 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For each running agent, show this turn's step count, latest action and elapsed time on the home card and pinned under the chat page header.

**Architecture:** The gateway already reads each agent's transcript for the card preview. Add (1) a per-pane turn tracker that remembers a byte offset and counts tool calls since the last prompt, parsing only appended lines; (2) a "latest action" preview for running agents (newest of tool summary or reply line); (3) a readable summary for Codex `exec` script tools. The web client renders the new optional `turn` field.

**Tech Stack:** TypeScript, Fastify gateway, Preact + signals, vitest, jsdom, @testing-library/preact.

**Spec:** `docs/superpowers/specs/2026-12-09-herdr-web-progress-glance-design.md`

## Global Constraints

- Bounded reads: first scan looks back at most **2 MiB** for the turn's prompt; an append larger than **1 MiB** since the last read triggers that rescan instead of a forward read. Latest-action preview reads at most the last 64 KiB (same as today's preview).
- No new herdr requests, nothing on the VPS, no new processes or persistent files.
- Only `working` agents with a located transcript get `turn`; all other cards and pages are unchanged.
- A step = one tool-call ID from `fmt.toolRefs(record).calls`; a turn starts at the last record where `fmt.isPromptRecord(record)`; elapsed = that prompt's timestamp, else the gateway-observed start of `working`, else not shown.
- Copy is bilingual through `src/web/messages.ts`. zh / en: `第 {n} 步` / `Step {n}`; `不到 1 分钟` / `<1 min`; `{minutes} 分钟` / `{minutes} min`; `{hours} 小时 {minutes} 分` / `{hours} h {minutes} min`.
- Tests, docs and commits use synthetic data only. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Generated with Claude Code`; no session IDs or links.
- Run node tools with `PATH=$HOME/miniconda3/envs/herdr-web/bin:$PATH`; tests with `npx vitest run <files>`.

## Review Focus

1. The transcript is replaced while the agent runs (Claude `/clear`, Codex `/new`): the tracker must recount for the new file, not add to the old count. → Task 3 test "recounts when the transcript identity changes".
2. The agent is mid-write when the gateway reads (last line has no newline): the partial line must not be counted or skipped. → Task 3 test "waits for a partial last line".
3. A huge tool output lands between two reads (> 1 MiB): reads stay bounded and the count stays right. → Task 3 test "rescans after a large append".
4. A turn whose prompt is more than 2 MiB back (gateway restarted mid-turn): no wrong count is shown, and counting becomes exact from the next prompt. → Task 3 test "unknown until the next prompt".
5. Codex scripts with escaped quotes, several calls, or no recognizable call: summary is sensible and never throws. → Task 1 tests.

---

### Task 1: Readable summaries for Codex `exec` scripts

**Files:**
- Modify: `src/server/transcripts/codex.ts` (custom_tool_call branch of `parseCodexRecords`)
- Test: `test/server/codex.test.ts`

**Interfaces:**
- Produces: `export function codexScriptSummary(name: string, input: string): string` in `codex.ts`.

- [ ] **Step 1: Write the failing tests** (new `describe('codex script summary')` block)

```ts
import { codexScriptSummary } from '../../src/server/transcripts/codex.js';
const s = (input: string) => codexScriptSummary('exec', input);
it('names the first command a script runs', () => {
  expect(s('text(await tools.exec_command({cmd:"npm test -- --run\\nsecond"}))')).toBe('exec_command · npm test -- --run');
  expect(s('tools.exec_command({workdir:"/repo/x",cmd:"git status"})')).toBe('exec_command · git status');
  expect(s('tools.exec_command({cmd:"echo \\"hi\\""})')).toBe('exec_command · echo "hi"');
});
it('counts the other calls in one script', () => {
  expect(s('await Promise.allSettled([tools.exec_command({cmd:"ls docs"}), tools.exec_command({cmd:"cat a.md"}), tools.view_image({path:"/tmp/a.png"})])'))
    .toBe('exec_command · ls docs +2');
});
it('names files for patches and images', () => {
  expect(s('tools.apply_patch("*** Begin Patch\\n*** Update File: /repo/my-project/src/app.ts\\n@@\\n-a\\n+b\\n*** End Patch")')).toBe('apply_patch · app.ts');
  expect(s('tools.view_image({path:"/tmp/shot.png"})')).toBe('view_image · shot.png');
  expect(s('text(await tools.write_stdin({session_id:3,chars:"y"}))')).toBe('write_stdin');
});
it('falls back to the tool name', () => {
  expect(s('const x = 1')).toBe('exec');
  expect(s('tools.exec_command({cmd:"' + 'a'.repeat(80) + '"})')).toBe(`exec_command · ${'a'.repeat(60)}…`);
});
it('parses exec tool rows with the script summary', () => {
  const rec = { type: 'response_item', timestamp: '2026-12-05T06:00:00.000Z',
    payload: { type: 'custom_tool_call', call_id: 'c9', name: 'exec', input: 'text(await tools.exec_command({cmd:"ls docs"}))' } };
  expect(parseCodexRecords([rec])[0]).toMatchObject({ kind: 'tool', summary: 'exec_command · ls docs' });
});
```

- [ ] **Step 2: Run to see them fail**

Run: `npx vitest run test/server/codex.test.ts`
Expected: FAIL — `codexScriptSummary` is not exported.

- [ ] **Step 3: Implement `codexScriptSummary(name, input)`**

Collect calls with `/tools\.([A-Za-z_]\w*)\(/g`. No call → `name`. For the first call, search the text between it and the next call: `exec_command` → `cmd:"…"` (double-quoted JS string, decode escapes with `JSON.parse('"' + raw + '"')`, fall back to the raw text) and reuse `toolSummary('exec_command', { cmd })`; `apply_patch` → `/\*\*\* (?:Update|Add|Delete) File: ([^\n\\]+)/` → basename; `view_image` → `path:"…"` → basename; else the bare inner name. Append ` +${count - 1}` when there are several calls. In `parseCodexRecords`, use it for `custom_tool_call` (keep `toolSummary` for `function_call`).

- [ ] **Step 4: Run the tests**

Run: `npx vitest run test/server/codex.test.ts`
Expected: PASS (existing fixture expectations unchanged).

- [ ] **Step 5: Commit**

```bash
git add src/server/transcripts/codex.ts test/server/codex.test.ts
git commit -m "fix(codex): name the command inside an exec script instead of showing exec"
```

### Task 2: Latest-action line for running agents

**Files:**
- Modify: `src/server/transcripts/paging.ts`
- Test: `test/server/paging.test.ts`

**Interfaces:**
- Produces: `export async function lastActionLine(source: TranscriptFile, fmt: TranscriptFormat): Promise<string | null>` — reads at most the last 64 KiB like `lastAssistantLine`; walking items from newest, returns the first non-`resultOnly` tool's `summary` or the first assistant item with a non-empty plain line.

- [ ] **Step 1: Write the failing tests** (use `prompt`, `reply`, `toolUse`, `toolResult` from `test/helpers/claudeGen.ts`, temp files as in the file's other tests)

```ts
it('lastActionLine prefers the newest step', async () => {
  const f = file([prompt('跑测试'), reply('先看一下'), toolUse('t1', 'npm test')]);
  expect(await lastActionLine(f, FORMATS.claude)).toBe('Bash · npm test');
});
it('lastActionLine shows a reply that came after the last tool', async () => {
  const f = file([prompt('跑测试'), toolUse('t1', 'npm test'), toolResult('t1', 'ok'), reply('**测试**通过')]);
  expect(await lastActionLine(f, FORMATS.claude)).toBe('测试通过');
});
it('lastActionLine is null without replies or tools', async () => {
  expect(await lastActionLine(file([prompt('跑测试')]), FORMATS.claude)).toBeNull();
});
```
(`file(lines)` = write `lines.join('\n') + '\n'` to a fresh temp file and return its path; add it if the test file has no such helper.)

- [ ] **Step 2: Run to see them fail** — `npx vitest run test/server/paging.test.ts`; Expected: FAIL, `lastActionLine` not exported.

- [ ] **Step 3: Implement** `lastActionLine` next to `lastAssistantLine`; share the 64 KiB scan/parse between them through one private helper so both stay one read.

- [ ] **Step 4: Run** — `npx vitest run test/server/paging.test.ts test/server/paging-io.test.ts`; Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/transcripts/paging.ts test/server/paging.test.ts
git commit -m "feat(transcripts): latest step or reply line for running agents"
```

### Task 3: Turn tracker (steps and start time, appended lines only)

**Files:**
- Create: `src/server/transcripts/turn.ts`
- Modify: `src/server/transcripts/paging.ts` (export `scanBackward`, `parseLines` and type `RecordLine`; no behavior change)
- Test: `test/server/turn.test.ts` (new)

**Interfaces:**
- Consumes: `scanBackward`, `parseLines`, `RecordLine` from `paging.ts`; `openTranscript`, `TranscriptFile` from `file.ts`; `TranscriptFormat`.
- Produces:
```ts
export interface TurnState { transcriptId: string; end: number; steps: number | null; startedAt: number | null }
export const TURN_LOOKBACK_BYTES = 2 * 1024 * 1024;
export const TURN_APPEND_BYTES = 1024 * 1024;
export async function readTurn(source: TranscriptFile, fmt: TranscriptFormat, prev?: TurnState): Promise<TurnState>
```
Forward path when `prev.transcriptId` matches, `prev.end <= size` and `size - prev.end <= TURN_APPEND_BYTES`: read `[prev.end, size)`, `parseLines`, fold each record (prompt → `steps = 0`, `startedAt` = prompt time; otherwise `steps += calls.length` when `steps !== null`), `end` = last complete record's `next` (unchanged if none). Otherwise rescan: `scanBackward` up to `TURN_LOOKBACK_BYTES`, stopping once a prompt is in the scan; count calls after the last prompt; no prompt → `steps: null, startedAt: null`; `end = scan.end ?? 0`. Prompt time = `fmt.parse([record]).find((i) => i.kind === 'user')?.ts ?? null`.

- [ ] **Step 1: Write the failing tests** (temp files + `appendFileSync`; Claude generator helpers; for a parallel call write one assistant record with two `tool_use` blocks inline)

```ts
it('counts tool calls since the last prompt and takes its time', async () => {
  const p = prompt('跑测试');
  const f = file([prompt('旧任务'), toolUse('o1', 'ls'), p, toolUse('t1', 'npm test'), toolResult('t1', 'ok'), parallel('t2', 't3'), reply('好')]);
  expect(await readTurn(f, FORMATS.claude)).toMatchObject({ steps: 3, startedAt: Date.parse(JSON.parse(p).timestamp) });
});
it('reads only what was appended', async () => {
  const f = file([prompt('跑测试'), toolUse('t1', 'npm test')]);
  const first = await readTurn(f, FORMATS.claude);
  appendFileSync(f, toolUse('t2', 'npm run build') + '\n');
  const next = await readTurn(f, FORMATS.claude, { ...first, steps: 100 });
  expect(next.steps).toBe(101);
  expect(next.end).toBe(statSync(f).size);
});
it('starts over at a new prompt', async () => { /* append prompt + one toolUse → steps 1, startedAt = new prompt time */ });
it('waits for a partial last line', async () => {
  // append toolUse without '\n' → steps and end unchanged; then append '\n' → steps + 1
});
it('recounts when the transcript identity changes', async () => {
  // prev from file A with steps 100; readTurn(fileB, fmt, prev) → B's own count
});
it('recounts when the file got shorter', async () => { /* prev.end > size → rescan result */ });
it('rescans after a large append', async () => {
  // after first read, append reply('x'.repeat(1.5 MiB)) + toolUse → steps = old + 1 via rescan
});
it('is unknown until the next prompt when the prompt is too far back', async () => {
  // [prompt, reply('x'.repeat(3 MiB)), toolUse] → { steps: null, startedAt: null }
  // append prompt + toolUse → { steps: 1, startedAt: that prompt's time }
});
it('counts Codex calls', async () => {
  // test/fixtures/codex/rollout-basic.jsonl → steps 2
});
```

- [ ] **Step 2: Run to see them fail** — `npx vitest run test/server/turn.test.ts`; Expected: FAIL, module not found.

- [ ] **Step 3: Implement `turn.ts`** as specified in Interfaces; export the three helpers from `paging.ts`.

- [ ] **Step 4: Run** — `npx vitest run test/server/turn.test.ts test/server/paging.test.ts test/server/paging-io.test.ts`; Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/transcripts/turn.ts src/server/transcripts/paging.ts test/server/turn.test.ts
git commit -m "feat(transcripts): count this turn's steps from appended lines only"
```

### Task 4: Agent list carries the turn

**Files:**
- Modify: `src/shared/types.ts` (`AgentSummary`), `src/server/agents/service.ts`
- Test: `test/server/agents.test.ts`

**Interfaces:**
- Consumes: `readTurn`, `TurnState` (Task 3); `lastActionLine` (Task 2).
- Produces: `AgentSummary.turn?: { steps: number | null; startedAt: number | null }` — present only when `status === 'working'` and the transcript is located.

Service changes: a `turns: Map<paneId, { path: string; state: TurnState }>` cache, pruned with the other caches and cleared on protocol recheck; dropped when the agent is not working or `readTurn` throws (then no `turn`). `startedAt = state.startedAt ?? observedAt`. For working agents with a transcript the preview uses `lastActionLine`; everything else keeps `lastAssistantLine` / screen as today.

- [ ] **Step 1: Write the failing tests** (write a separate `sess-run.jsonl` under the test's Claude project dir, as the `sess-new` test does)

```ts
it('running agents report this turn', async () => {
  // transcript: prompt('跑测试'), toolUse('t1','npm test'), toolResult('t1','ok'), toolUse('t2','npm run build')
  // agent working with agent_session sess('sess-run')
  expect(card.turn).toEqual({ steps: 2, startedAt: Date.parse(promptTimestamp) });
  expect(card.preview).toBe('Bash · npm run build');
});
it('steps grow as the transcript grows', async () => { /* append toolUse, list again → steps 3 */ });
it('other agents have no turn', async () => { /* idle agent on the same transcript → turn undefined, preview = last reply line */ });
it('falls back to the observed start when the prompt is out of reach', async () => {
  // transcript without any prompt record; first list() idle (seq 1); then working with state_change_seq 2 at clock.now = T
  expect(card.turn).toEqual({ steps: null, startedAt: T });
});
```

- [ ] **Step 2: Run to see them fail** — `npx vitest run test/server/agents.test.ts`; Expected: FAIL on `turn`.

- [ ] **Step 3: Implement** the type field and service changes.

- [ ] **Step 4: Run** — `npx vitest run test/server/agents.test.ts test/server/live.test.ts` and `npm run typecheck`; Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/shared/types.ts src/server/agents/service.ts test/server/agents.test.ts
git commit -m "feat(agents): report each running agent's step, latest action and start"
```

### Task 5: Show it on the card and under the chat header; docs

**Files:**
- Modify: `src/web/messages.ts`, `src/web/agents-view.ts`, `src/web/components/AgentCard.tsx`, `src/web/pages/AgentDetail.tsx`, `src/web/styles/app.css`, `README.md`, `README.en.md`
- Test: `test/web/agents-view.test.ts`, `test/web/agent-list.test.tsx`, `test/web/agent-detail.test.tsx`

**Interfaces:**
- Consumes: `AgentSummary.turn` (Task 4).
- Produces in `agents-view.ts`: `turnDuration(startedAt: number | null, now: number): string` ('' when null) and `turnLine(a: AgentSummary): string` (`第 N 步` when `steps !== null`, then `preview` if non-empty, joined with ` · `).
- Message keys: `turnStep`, `turnUnderMinute`, `turnMinutes`, `turnHours` with the Global Constraints copy.

- [ ] **Step 1: Write the failing tests**

```ts
// agents-view
expect(turnDuration(null, now)).toBe('');
expect(turnDuration(now - 30_000, now)).toBe('不到 1 分钟');
expect(turnDuration(now - 12 * 60_000, now)).toBe('12 分钟');
expect(turnDuration(now - 65 * 60_000, now)).toBe('1 小时 5 分');
expect(turnLine(summary({ paneId: 'w1:p1', status: 'working', preview: 'Bash · npm test', turn: { steps: 23, startedAt: now } }))).toBe('第 23 步 · Bash · npm test');
expect(turnLine(summary({ paneId: 'w1:p1', status: 'working', preview: 'Bash · npm test', turn: { steps: null, startedAt: null } }))).toBe('Bash · npm test');
// English: language.value = 'en' → 'Step 23 · Bash · npm test', '12 min', '<1 min', '1 h 5 min' (reset language afterwards)

// agent-list: a working card with turn { steps: 23, startedAt: now - 12 min } shows '12 分钟' in .time and
// '进行中 · 第 23 步 · Bash · npm test' in .p; a working card without turn still shows its relative time and preview.

// agent-detail: working agent with that turn renders .turn-line '第 23 步 · Bash · npm test · 12 分钟';
// an idle agent renders no .turn-line.
```

- [ ] **Step 2: Run to see them fail** — `npx vitest run test/web/agents-view.test.ts test/web/agent-list.test.tsx test/web/agent-detail.test.tsx`; Expected: FAIL.

- [ ] **Step 3: Implement**
  - `AgentCard`: for `status === 'working' && a.turn`, the time slot shows `turnDuration(...)` (fall back to `relativeTime` when it is ''), and the text after the status label is `turnLine(a)`.
  - `AgentDetail`: below `.dh`, while working with `turn`, a `<div class="turn-line">` with `turnLine` and the duration joined by ` · `, in a small component that re-renders every 30 s.
  - CSS `.turn-line`: one line, muted, 12 px, ellipsis, padded to align with the header text.
  - README (zh features list + 「在手机上使用」) and README.en (Features + "Using it on your phone"): one bullet/paragraph saying running agents show this turn's step, latest action and elapsed time on the card and under the chat header.

- [ ] **Step 4: Run** — the three web test files, then the whole suite `npx vitest run` and `npm run typecheck`; Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/web/messages.ts src/web/agents-view.ts src/web/components/AgentCard.tsx src/web/pages/AgentDetail.tsx src/web/styles/app.css README.md README.en.md test/web/agents-view.test.ts test/web/agent-list.test.tsx test/web/agent-detail.test.tsx
git commit -m "feat(web): show this turn's step, latest action and time for running agents"
```
