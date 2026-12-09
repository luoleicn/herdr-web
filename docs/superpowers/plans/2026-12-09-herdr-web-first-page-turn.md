# First Page Shows the Whole Turn — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opening an agent's chat shows at least the current turn (from the user's prompt), pages are sized by what is shown rather than raw transcript bytes, and the chat view tops itself up when a page doesn't fill the screen.

**Architecture:** All server changes are in `src/server/transcripts/paging.ts`: `pageCut` measures parsed (clipped) items instead of raw bytes and never settles on an item-less page; `readPage` without `before` anchors at the latest prompt (`turnCut` / `firstPageCut`), scanning up to 8 MiB with doubling check intervals. The client change is one effect in `src/web/components/ChatView.tsx`.

**Tech Stack:** TypeScript, Node 24 (`PATH=$HOME/miniconda3/envs/herdr-web/bin:$PATH`), vitest, Preact + @testing-library/preact (jsdom).

**Spec:** `docs/superpowers/specs/2026-12-09-herdr-web-first-page-turn-design.md`

## Global Constraints

- Turn page limits: `TURN_PAGE_BYTES = 384 * 1024` (shown bytes, after `clipMessage`), `TURN_PAGE_MAX_ITEMS = 100`.
- First page looks back at most `TURN_SCAN_BYTES = 8 * 1024 * 1024`; older pages keep `PAGE_SCAN_BYTES = 2 MiB`.
- Fill rule unchanged in shape: at least `minItems` (30) items or `maxBytes` (256 KiB) — but bytes are now shown bytes.
- Expensive stop checks run at doubling scan sizes (64 KiB, 128 KiB, … 8 MiB).
- Client: at most 3 automatic older-page loads per ChatView mount; only when `clientHeight > 0 && scrollHeight <= clientHeight`.
- `readSince`, transcript parsers and the API shape do not change.
- Code, tests, docs and commits use synthetic data only; no hostnames, ports or session IDs. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Generated with Claude Code`, never a session link.

## Review Focus

- Transcript appended while the first page scans 8 MiB: must still return a consistent page or `TranscriptChangedError`, never a crash.
- Codex and Antigravity first pages: anchoring uses each format's `isPromptRecord` (Codex injected AGENTS.md / environment messages are not prompts).
- A prompt record that is itself huge (pasted 1 MB text): the turn must be judged by its clipped size and still show.
- Worst-case cost on a 200 MB transcript whose current turn is longer than 8 MiB: bounded reads and a handful of parses (target ≤ 300 ms).
- Live updates right after a near-limit first page: client window (120 items / 512K chars) should not drop the prompt after only a few new items.

---

### Task 1: Pages are sized by what is shown and never settle on an empty page

**Files:**
- Modify: `src/server/transcripts/paging.ts` (`pageCut`, new `shownBytes`)
- Modify: `test/helpers/claudeGen.ts` (new `hidden`)
- Test: `test/server/paging.test.ts`

**Interfaces:**
- Produces: `function shownBytes(items: ChatItem[]): number` (JSON bytes of `items.map(clipMessage)`); `pageCut(scan, fmt, minItems, maxBytes, allowSplit?)` with `maxBytes` now in shown bytes; test helper `hidden(bytes: number): string` → a Claude record of type `api-request-blob` that parses to no items.

- [ ] **Step 1: Write the failing tests** in `test/server/paging.test.ts` (use the existing `lines(...)` helper; move it above the new tests if needed)

```ts
it('fills a page by what is shown, not by hidden records', async () => {
  const records: string[] = [];
  for (let i = 1; i <= 40; i++) records.push(prompt(`问题 ${i}`), reply(`回答 ${i}`), hidden(50 * 1024));
  const f = lines(...records);
  const page = await readPage(f, fmt, {});
  expect(page.items).toHaveLength(30);
  const older = await readPage(f, fmt, { before: page.before! });
  expect(older.items).toHaveLength(30);
});

it('never settles on a page with nothing to show', async () => {
  const ids = Array.from({ length: 35 }, (_, i) => `b${i}`);
  const batchCall = JSON.stringify({ type: 'assistant', uuid: 'a-batch', timestamp: '2026-12-05T06:00:00.000Z', isSidechain: false,
    message: { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } })) } });
  const batchResult = JSON.stringify({ type: 'user', uuid: 'u-batch', timestamp: '2026-12-05T06:00:01.000Z', isSidechain: false,
    message: { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })) } });
  const f = lines(...turns(2).trim().split('\n'), batchCall, batchResult, hidden(100), hidden(100));
  const page = await readPage(f, fmt, {});
  expect(page.items.length).toBeGreaterThanOrEqual(35);
});
```

`hidden` in `test/helpers/claudeGen.ts`: `JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(bytes) })`.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/server/paging.test.ts`
Expected: both new tests FAIL (first: fewer than 30 items because raw bytes cap the page; second: 0 items because the cut falls back to the hidden-only page).

- [ ] **Step 3: Implement** in `paging.ts`: `shownBytes`; in `pageCut` compute `items = parse(fmt, records.slice(cut))` once per probe and use `items.length >= minItems || shownBytes(items) >= maxBytes`; prefer `smaller` only when the bigger page is over (`> minItems` items or `> maxBytes` shown) **and** `parse(fmt, records.slice(smaller)).length > 0`.

- [ ] **Step 4: Run to verify**

Run: `npx vitest run test/server/paging.test.ts`
Expected: PASS, including all existing paging tests (if an existing expectation changes, it is a finding: rule and ledger it).

- [ ] **Step 5: Commit**

```bash
git add src/server/transcripts/paging.ts test/server/paging.test.ts test/helpers/claudeGen.ts
git commit -m "fix(transcripts): size chat pages by what is shown"
```

### Task 2: The first page starts at the turn's prompt

**Files:**
- Modify: `src/server/transcripts/paging.ts` (`readPage`, new `turnCut`, `turnFits`, `firstPageCut`, constants)
- Test: `test/server/paging.test.ts`, `test/server/agy.test.ts`

**Interfaces:**
- Consumes: `shownBytes`, `pageCut` from Task 1.
- Produces: `readPage(source, fmt, opts)` — same signature; without `opts.before` the page starts at the latest legal cut at or before the last prompt when that turn fits (`≤ TURN_PAGE_MAX_ITEMS` items and `≤ TURN_PAGE_BYTES` shown), else the Task 1 fill page.

- [ ] **Step 1: Write the failing tests** in `test/server/paging.test.ts`

```ts
it('first page starts at the turn prompt past hidden records', async () => {
  const records = [...turns(3).trim().split('\n'), prompt('新任务')];
  for (let i = 0; i < 20; i++) records.push(toolUse(`n${i}`, 'ls'), toolResult(`n${i}`, 'a'));
  records.push(hidden(600 * 1024));
  for (let i = 0; i < 15; i++) records.push(toolUse(`m${i}`, 'pwd'), toolResult(`m${i}`, 'b'));
  records.push(hidden(600 * 1024), reply('完成'));
  const page = await readPage(lines(...records), fmt, {});
  expect(page.items[0]).toMatchObject({ kind: 'user', text: '新任务' });
  expect(page.items.at(-1)).toMatchObject({ kind: 'assistant', markdown: '完成' });
});

it('first page shows a long turn whole when it fits', async () => {
  const records = [prompt('上一轮'), reply('好'), prompt('重构')];
  for (let i = 0; i < 60; i++) records.push(toolUse(`r${i}`, 'ls'), toolResult(`r${i}`, 'ok'));
  const page = await readPage(lines(...records, reply('重构完成')), fmt, {});
  expect(page.items).toHaveLength(62);
  expect(page.items[0]).toMatchObject({ kind: 'user', text: '重构' });
});

it('first page falls back to the newest part when the turn has too many items', async () => {
  const records = [prompt('大任务')];
  for (let i = 0; i < 110; i++) records.push(toolUse(`m${i}`, 'ls'), toolResult(`m${i}`, 'ok'));
  const page = await readPage(lines(...records), fmt, {});
  expect(page.items).toHaveLength(30);
  expect(page.items.some((i) => i.kind === 'user')).toBe(false);
  expect(page.before).not.toBeNull();
});

it('first page looks back up to 8 MiB for the prompt', async () => {
  const near = [prompt('近的提问')];
  for (let i = 0; i < 6; i++) near.push(toolUse(`h${i}`, 'ls'), hidden(1024 * 1024), toolResult(`h${i}`, 'ok'));
  expect((await readPage(lines(...near, reply('好了')), fmt, {})).items[0]).toMatchObject({ text: '近的提问' });

  const far = [prompt('远的提问'), ...Array.from({ length: 9 }, () => hidden(1024 * 1024)), reply('最新回复')];
  const page = await readPage(lines(...far), fmt, {});
  expect(page.items.some((i) => i.kind === 'user')).toBe(false);
  expect(page.items.at(-1)).toMatchObject({ markdown: '最新回复' });
  expect(page.before).not.toBeNull();
});
```

Update existing expectations that this behavior changes by design (ledger each as a ruling):
- `keeps a pending call with the newest page while within the lookback` → the page now starts at the prompt; assert `page.items.find((i) => i.id === 'pending')` has `status: 'pending'` and `items[0]` is the prompt.
- `shows a bounded excerpt of an oversized message without losing earlier history` → first page is `[prompt '更早的提问', reply excerpt]`, `limited: true`, `before: null`.
- `test/server/agy.test.ts` newest/older paging check → the newest page (no `before`) now shows the whole turn; keep the older-page check by reading the newest page with `before: statSync(file).size` and add an assertion that the page without `before` starts with the prompt.
- Any other existing test whose first page changes because it now reads further back (e.g. the oversized-record part of `resets after truncation, a large gap or a tool result beyond the lookback`): keep its intent by reading with `before: statSync(f).size` (older-page mode, 2 MiB) and add one assertion of the new first-page result.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/server/paging.test.ts test/server/agy.test.ts`
Expected: new tests 1, 2 and 4 FAIL (prompt missing / 30 items instead of 62); test 3 passes already (guard for the fallback); the updated expectations FAIL against the Task 1 code.

- [ ] **Step 3: Implement** in `paging.ts`. Constants from Global Constraints. New helpers:

```ts
/** Latest legal cut at or before the last prompt: where the current turn's page starts. */
function turnCut(scan: Scan, fmt: TranscriptFormat): number | undefined {
  const prompt = scan.records.findLastIndex((r) => fmt.isPromptRecord(r.value));
  if (prompt < 0) return undefined;
  return legalCuts(scan, fmt, scan.bytes >= LOOKBACK_BYTES).findLast((c) => c <= prompt);
}

function turnFits(items: ChatItem[]): boolean {
  return items.length <= TURN_PAGE_MAX_ITEMS && shownBytes(items) <= TURN_PAGE_BYTES;
}

function firstPageCut(scan: Scan, fmt: TranscriptFormat, minItems: number, maxBytes: number): number | undefined {
  const fill = pageCut(scan, fmt, minItems, maxBytes);
  const turn = turnCut(scan, fmt);
  if (turn === undefined || (fill !== undefined && fill <= turn)) return fill;
  return turnFits(parse(fmt, scan.records.slice(turn))) ? turn : fill;
}
```

In `readPage`: `const first = opts.before === undefined;` scan cap `first ? TURN_SCAN_BYTES : PAGE_SCAN_BYTES`; the stop callback only evaluates when `s.atStart || s.bytes >= nextCheck` (then `nextCheck = s.bytes * 2`, starting at 0); it stops when `pageCut(...) !== undefined` and, for the first page, also `s.atStart || turnCut(s, fmt) !== undefined || !turnFits(parse(fmt, s.records))`. After the scan, compute `cut = first ? firstPageCut(scan, …) : pageCut(scan, …)` once on the final scan; the existing `forced` / `boundedPage` path is unchanged.

- [ ] **Step 4: Run to verify**

Run: `npx vitest run test/server`
Expected: PASS.

- [ ] **Step 5: Measure on real transcripts** (local only; prints counts, no content)

Write a local replay script `replay-first.mjs` in the session scratchpad (never committed): like the analysis script `replay-open.mjs`, but for each sampled boundary (40 per file) copy the newest `min(boundary, 9 MiB)` bytes before it (starting at a line start) into one reused temp file and call `readPage(temp, fmt, {})` without `before`, so the first-page path runs. Report per format: no-prompt %, no-prompt-and-no-reply %, empty %, avg/max ms (readPage only), and response size p50/p99.

Run it twice: with the main checkout's deployed `dist/server/transcripts/paging.js` (old code = baseline) and, after `npm run build`, with this worktree's `dist/server/transcripts/paging.js`.
Expected: new Claude and Codex "no prompt" ≤ 10% each (baseline ≈ 55% / 37%); "empty" ≈ 0; avg ≤ 5 ms, max ≤ 300 ms; response p99 ≤ 512 KB.

- [ ] **Step 6: Commit**

```bash
git add src/server/transcripts/paging.ts test/server/paging.test.ts test/server/agy.test.ts
git commit -m "feat(transcripts): open a chat at the current turn's prompt"
```

### Task 3: The chat tops itself up when a page doesn't fill the screen

**Files:**
- Modify: `src/web/components/ChatView.tsx`
- Test: `test/web/chat-view.test.tsx`

**Interfaces:**
- Consumes: existing `ChatView` props (`before`, `onLoadOlder`) and its `loadOlder()`.
- Produces: no new props.

- [ ] **Step 1: Write the failing tests** (stub `clientHeight` / `scrollHeight` on `HTMLElement.prototype` for elements with class `msgs`; restore in `afterEach`)

```tsx
it('loads earlier messages by itself while they do not fill the screen, at most three times', async () => {
  sizes = { clientHeight: 600, scrollHeight: 200 };
  let before = 1000;
  const items = [{ kind: 'assistant', id: 'a1', ts: null, markdown: '只有一句' }] as ChatItem[];
  const onLoadOlder = vi.fn(async () => {
    before -= 100;
    view.rerender(<ChatView paneId="fixture" items={items} before={before} onLoadOlder={onLoadOlder} />);
  });
  const view = render(<ChatView paneId="fixture" items={items} before={before} onLoadOlder={onLoadOlder} />);
  await vi.waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(3));
  await new Promise((r) => setTimeout(r, 30));
  expect(onLoadOlder).toHaveBeenCalledTimes(3);
});

it('does not load by itself once the page fills the screen', async () => {
  sizes = { clientHeight: 600, scrollHeight: 900 };
  const onLoadOlder = vi.fn(async () => {});
  render(<ChatView paneId="fixture" items={[{ kind: 'assistant', id: 'a1', ts: null, markdown: '很多内容' }] as ChatItem[]} before={1000} onLoadOlder={onLoadOlder} />);
  await new Promise((r) => setTimeout(r, 30));
  expect(onLoadOlder).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/web/chat-view.test.tsx`
Expected: the first test FAILS (0 calls); the second passes already (guard test).

- [ ] **Step 3: Implement** in `ChatView.tsx`: `const AUTO_LOADS = 3;` a `autoLoads = useRef(0)`; a `useEffect` on `[props.items, props.before, loading]` that returns early unless `box.current`, `props.before !== null`, `!pending.current`, `!loadError`, `autoLoads.current < AUTO_LOADS`, `clientHeight > 0` and `scrollHeight <= clientHeight`; otherwise increments `autoLoads` and calls `void loadOlder()`.

- [ ] **Step 4: Run to verify**

Run: `npx vitest run test/web && npm run typecheck`
Expected: PASS, typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add src/web/components/ChatView.tsx test/web/chat-view.test.tsx
git commit -m "feat(web): load earlier messages by itself while the chat is shorter than the screen"
```
