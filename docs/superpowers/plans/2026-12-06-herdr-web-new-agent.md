# 在手机上新建工作区和 agent：实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 手机首页右上角「＋」新建 herdr 工作区，工作区标题旁「＋」在该工作区里启动 Claude / Codex / Antigravity（新任务或恢复以前的会话），启动后直接进入对话页。

**Architecture:** 网关新增 `src/server/launch/`：已安装 agent 检测、目录工具、会话目录、启动器；新增一个 Fastify 插件 `launch-routes.ts`，挂在 `/herdr/api/launch/` 下。启动一律走 herdr socket（`workspace.create` / `tab.create` / `agent.start` / `agent.prompt` / `tab.close`），focus 一律为 false。前端新增两个页面（新建工作区、新建 agent）、一个目录选择组件，首页加两个入口。

**Tech Stack:** Node 24（conda 环境 `herdr-web`）、TypeScript、Fastify 5、Preact + signals、Vite、vitest + jsdom + testing-library、`node:sqlite`。

**Spec:** `docs/superpowers/specs/2026-12-06-herdr-web-new-agent-design.md`（草图 `docs/superpowers/specs/assets/2026-12-06-new-agent-mockup.html`）

## Global Constraints

- 所有命令前缀 `PATH=$HOME/miniconda3/envs/herdr-web/bin:$PATH`（nvm 会遮住 conda 的 node）。测试 `npm test`，类型检查 `npm run typecheck`。
- **在 git worktree 里执行**（superpowers:using-git-worktrees），分支从 `main` 切出。写计划时 `main` 的工作区里有另一个会话未提交的改动，涉及 `api-routes.ts`、`operations.ts`、`api.ts`、`AgentDetail.tsx`、`Composer.tsx`、`app.css` 等；开工前和合并前都要 `git fetch`/rebase 到最新 `main`，冲突以 `main` 上已提交的为准再叠加本计划的改动。
- 代码、测试、文档、提交信息只用占位数据（`/repo/p`、`~/code/demo`、合成 UUID、`w1:p1`）。不得出现真实主机、域名、端口、用户名、真实会话 ID 或对话内容。
- 提交信息结尾只写 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` 和 `Generated with Claude Code`，**不写任何会话 ID 或会话链接**。
- 不改服务器、nginx、隧道；新接口都在现有 `/herdr/api/` 前缀下。
- 调用 herdr 时 `focus` 一律为 `false`，不调用任何 focus 方法。
- 支持的 agent 固定为 `claude`、`codex`、`agy`（显示名 Claude、Codex、Antigravity）。「接着做」只列 Claude 和 Codex。
- 上限常量（名称和值照抄）：`SESSION_WINDOW_DAYS = 30`、`CLAUDE_MAX_FILES = 500`、`HEAD_TAIL_BYTES = 64 * 1024`、`SESSIONS_PER_GROUP = 50`、`BROWSE_MAX = 200`、`RECENT_DIRS_MAX = 30`、`CATALOG_TTL_MS = 30_000`、`DETECT_TTL_MS = 600_000`、`DETECT_RETRY_MS = 60_000`、`DETECT_TIMEOUT_MS = 10_000`、`SHELL_WAIT_MS = 10_000`、`AGENT_START_TIMEOUT_MS = 40_000`、`LABEL_MAX = 40`、`LAST_MESSAGE_MAX = 200`、`TITLE_MAX = 120`。
- 界面文案中文，样式只用 `tokens.css` 变量，布局照草图。
- 审计日志不记目录路径和消息内容。

## Review Focus

1. **长时间启动期间重复点击或网络重试**：同一个操作 ID 的请求只建一个标签页、只调用一次 `agent.start`。测试在 Task 9。
2. **新标签页的 shell 还没到提示符**（zsh 加载约 2 秒）：`agent.start` 必须等 shell 就绪后才调用。测试在 Task 8。
3. **要恢复的会话目录已经被删除或移走**：返回 `session_dir_missing`，不建标签页。测试在 Task 9。
4. **手机页面打开期间，电脑上关掉了这个工作区**：返回 `workspace_not_found`，不调用 `tab.create`。测试在 Task 8。
5. **Claude 记录目录里文件很多**：只读最新的 `CLAUDE_MAX_FILES` 个，每个只读头尾各 64 KiB。测试在 Task 6。

---

### Task 1: 核实 herdr 新建接口的实际行为

不写产品代码，只把结果记入台账，供后面的 fake herdr 和 Task 8 使用。在**独立的 herdr 会话**里做，不碰用户正在用的会话。

**Files:**
- 无（结果写进 `.superpowers/sdd/<plan>/progress.md` 的 `Ruling:` 行）

- [ ] **Step 1: 起一个独立的 headless herdr 会话**

Run: `herdr --session hw-launch-check server &`，然后 `herdr --session hw-launch-check status`
Expected: 显示该会话的 server 在运行。

- [ ] **Step 2: 新建工作区并立刻启动 agent，记录返回结构和错误码**

```bash
H="herdr --session hw-launch-check"
mkdir -p /tmp/hw-launch-check && cd /tmp/hw-launch-check
$H workspace create --cwd /tmp/hw-launch-check --no-focus      # 记录 .result 里 workspace / tab / root_pane 的字段名
$H agent start t1 --kind codex --pane <root_pane_id> --timeout 40000   # 立刻执行，不等 shell
$H tab create --workspace <workspace_id> --cwd /tmp --no-focus  # 记录 .result 结构
$H agent start t2 --kind claude --pane <新 root_pane_id> -- --resume 00000000-0000-4000-8000-000000000000
$H tab close <tab_id>
```
Expected（逐项记录实际值）：
- `workspace.create` 的结果路径是否为 `result.workspace.workspace_id`、`result.tab.tab_id`、`result.root_pane.pane_id`；
- shell 未就绪时 `agent start` 是等待、成功还是报错（错误码是什么）；
- 新目录第一次启动时是否返回 `agent_not_ready`；
- 不存在的会话 ID 时 Claude 的表现（报错码或启动后退出）。

- [ ] **Step 3: 停掉检查用的会话**

Run: `herdr --session hw-launch-check server stop && rm -rf /tmp/hw-launch-check`
Expected: 会话停止。

- [ ] **Step 4: 写台账**

写 `Task 1: Ruling: <各项实测结果> — <对 Task 2 normalizeCreated 和 Task 8 waitForShell 的影响> — <若错>`。如果结果路径和上面不同，Task 2 的 `normalizeCreated` 按实测路径实现；如果 `agent.start` 本身会等 shell，Task 8 的 `waitForShell` 照样保留（无害），在台账注明。

---

### Task 2: herdr 方法、窗格类型、配置和审计字段

**Files:**
- Modify: `src/server/herdr/types.ts`
- Modify: `src/shared/types.ts`
- Modify: `src/server/config.ts`, `config.example.toml`
- Modify: `src/server/audit.ts`
- Test: `test/server/herdr-types.test.ts`（新建）, `test/server/config.test.ts`, `test/server/audit.test.ts`（没有就新建）

**Interfaces:**
- Produces:
  - `HerdrMethod` 增加 `'pane.list' | 'workspace.create' | 'tab.create' | 'tab.close' | 'agent.start'`
  - `interface RawPane { pane_id: string; workspace_id: string; tab_id: string; cwd: string; focused: boolean; agent: string | null }`
  - `normalizePanes(result: unknown): RawPane[]`
  - `interface Created { workspaceId: string; tabId: string; rootPaneId: string }`；`normalizeCreated(result: unknown): Created`
  - `src/shared/types.ts`：`export type LaunchKind = 'claude' | 'codex' | 'agy'`
  - `Config.launch: { agents: LaunchKind[] | null }`
  - `AuditEntry` 增加 `workspaceId?: string; kind?: string; resume?: boolean`，`outcome` 增加 `'failed'`

- [ ] **Step 1: 写失败的测试**

```ts
// test/server/herdr-types.test.ts
it('normalizes pane.list and drops malformed entries', () => {
  const panes = normalizePanes({ panes: [
    { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', cwd: '/repo/p', focused: true, agent: 'claude' },
    { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2' },
    { workspace_id: 'w1' },
  ] });
  expect(panes).toEqual([
    { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', cwd: '/repo/p', focused: true, agent: 'claude' },
    { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2', cwd: '', focused: false, agent: null },
  ]);
  expect(() => normalizePanes({ panes: null })).toThrow(HerdrShapeError);
});
it('reads ids from a creation result', () => {
  expect(normalizeCreated({ workspace: { workspace_id: 'w3' }, tab: { tab_id: 'w3:t1', workspace_id: 'w3' }, root_pane: { pane_id: 'w3:p1' } }))
    .toEqual({ workspaceId: 'w3', tabId: 'w3:t1', rootPaneId: 'w3:p1' });
  expect(normalizeCreated({ tab: { tab_id: 'w1:t4', workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p9' } }))
    .toEqual({ workspaceId: 'w1', tabId: 'w1:t4', rootPaneId: 'w1:p9' });
  expect(() => normalizeCreated({ tab: {} })).toThrow(HerdrShapeError);
});
// test/server/config.test.ts
it('reads launch.agents and rejects unknown kinds', () => {
  expect(testConfig().launch.agents).toBeNull();
  expect(testConfig((t) => `${t}\n[launch]\nagents = ["codex", "agy"]\n`).launch.agents).toEqual(['codex', 'agy']);
  expect(() => testConfig((t) => `${t}\n[launch]\nagents = ["gemini"]\n`)).toThrow('launch.agents');
});
// test/server/audit.test.ts
it('records launch fields without paths', () => {
  log.write({ deviceId: 'd1', action: 'start_agent', workspaceId: 'w1', paneId: 'w1:p2', kind: 'codex', resume: true, outcome: 'failed' });
  expect(lastLine()).toMatchObject({ action: 'start_agent', workspaceId: 'w1', paneId: 'w1:p2', kind: 'codex', resume: true, outcome: 'failed' });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/herdr-types.test.ts test/server/config.test.ts test/server/audit.test.ts`
Expected: FAIL（`normalizePanes` 未定义、`launch` 不存在、字段未写入）。

- [ ] **Step 3: 实现**

`normalizeCreated` 的 `workspaceId` 取 `result.workspace?.workspace_id ?? result.tab?.workspace_id`（Task 1 实测不同则按实测）。配置节 `[launch]` 的 `agents` 缺省为 `null`，非数组或含三种以外的值时抛 `config: launch.agents may only contain "claude", "codex", "agy"`。`config.example.toml` 加注释掉的示例节。`AuditLog.write` 把三个新字段写进 JSON 行。

- [ ] **Step 4: 运行测试和类型检查**

Run: `npx vitest run test/server && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/herdr/types.ts src/shared/types.ts src/server/config.ts config.example.toml src/server/audit.ts test/server
git commit -m "feat(launch): herdr creation methods, pane list, launch config and audit fields"
```

---

### Task 3: 操作回执能重放结果值

新建接口要在重试和网关重启后返回同一个 `paneId`，现有回执只能重放 `{ ok: true }`。

**Files:**
- Modify: `src/server/http/operations.ts`
- Test: `test/server/operations.test.ts`

**Interfaces:**
- Produces: `run<T extends object = { ok: true }>(lockKey: string, key: string | null, fingerprint: string, action: () => Promise<T>): Promise<T>`。第一个参数原来叫 `paneId`，语义不变：同一时刻同一个 `lockKey` 只允许一个操作。落盘的 `Stored` 增加 `value?: unknown`，`state: 'ok'` 时重放 `value`（缺省时重放 `{ ok: true }`，兼容旧文件）。
- Consumes: 现有调用方（`api-routes.ts`）不改。

- [ ] **Step 1: 写失败的测试**

```ts
it('replays the recorded value of a completed operation after a restart', async () => {
  const path = file();
  await new OperationReceipts({ file: path }).run('ws:w1', 'dev:op-9', 'fp', async () => ({ paneId: 'w1:p7', state: 'ready' }));
  let runs = 0;
  const again = await new OperationReceipts({ file: path }).run('ws:w1', 'dev:op-9', 'fp', async () => { runs++; return { paneId: 'x', state: 'ready' }; });
  expect(again).toEqual({ paneId: 'w1:p7', state: 'ready' });
  expect(runs).toBe(0);
});
it('still replays ok receipts written without a value', async () => {
  const path = file();
  writeFileSync(path, JSON.stringify({ receipts: { 'dev:op-1': { fingerprint: 'fp', state: 'ok', expiresAt: Date.now() + 60_000 } } }));
  await expect(new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-1', 'fp', ok)).resolves.toEqual({ ok: true });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/operations.test.ts`
Expected: 第一个测试 FAIL（重放得到 `{ ok: true }`）。

- [ ] **Step 3: 实现**：成功时 `record(key, { fingerprint, state: 'ok', value })`；重放 `state === 'ok'` 时 `Promise.resolve(previous.value ?? { ok: true })`。

- [ ] **Step 4: 运行全部服务端测试**

Run: `npx vitest run test/server && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/http/operations.ts test/server/operations.test.ts
git commit -m "feat(server): operation receipts replay the recorded result"
```

---

### Task 4: 已安装 agent 检测

**Files:**
- Create: `src/server/launch/agents.ts`
- Test: `test/server/launch-agents.test.ts`

**Interfaces:**
- Consumes: `LaunchKind`（Task 2）
- Produces:
  ```ts
  export const LAUNCHABLE: Record<LaunchKind, { executable: string; label: string; resumeArgs: ((id: string) => string[]) | null }>;
  // claude: ['--resume', id]；codex: ['resume', id]；agy: null
  export type ShellRunner = (shell: string, script: string, env: Record<string, string>, timeoutMs: number) => Promise<string>;
  export function parseDetected(output: string): LaunchKind[];
  export class AgentDetector {
    constructor(opts: { override: LaunchKind[] | null; run?: ShellRunner; shell?: string; env?: { HOME: string; USER: string }; now?: () => number });
    available(): Promise<LaunchKind[]>;
    warm(): void;
  }
  ```

- [ ] **Step 1: 写失败的测试**

```ts
it('parses only "<kind> found" lines', () => {
  expect(parseDetected('banner\nclaude found\nagy found\ngemini found\n  codex found\n')).toEqual(['claude', 'agy']);
});
it('uses the configured list without starting a shell', async () => {
  const run = vi.fn();
  expect(await new AgentDetector({ override: ['codex'], run }).available()).toEqual(['codex']);
  expect(run).not.toHaveBeenCalled();
});
it('probes once per ten minutes and shares a probe between callers', async () => {
  let t = 0;
  const run = vi.fn(async () => 'claude found\ncodex found\n');
  const d = new AgentDetector({ override: null, run, now: () => t, shell: '/bin/zsh', env: { HOME: '/home/u', USER: 'u' } });
  expect(await Promise.all([d.available(), d.available()])).toEqual([['claude', 'codex'], ['claude', 'codex']]);
  t = 599_000; await d.available();
  expect(run).toHaveBeenCalledTimes(1);
  t = 600_001; await d.available();
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0]![2]).toEqual({ HOME: '/home/u', USER: 'u', SHELL: '/bin/zsh', TERM: 'dumb' });
  expect(run.mock.calls[0]![3]).toBe(10_000);
});
it('returns nothing after a failed probe and retries a minute later', async () => {
  let t = 0;
  const run = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue('agy found\n');
  const d = new AgentDetector({ override: null, run, now: () => t });
  expect(await d.available()).toEqual([]);
  t = 59_000; expect(await d.available()).toEqual([]);
  t = 60_001; expect(await d.available()).toEqual(['agy']);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/launch-agents.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

脚本固定为 `for c in claude codex agy; do command -v "$c" >/dev/null 2>&1 && echo "$c found"; done`。默认 `ShellRunner` 用 `execFile(shell, ['-lic', script], { env, timeout, maxBuffer: 64 * 1024 })`，stdin 用 `'ignore'`；`shell` 缺省取 `process.env.SHELL || '/bin/sh'`。结果按 `LAUNCHABLE` 的键顺序返回。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/server/launch-agents.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/launch/agents.ts test/server/launch-agents.test.ts
git commit -m "feat(launch): detect installed agents through the login shell"
```

---

### Task 5: 目录工具

**Files:**
- Create: `src/server/launch/dirs.ts`
- Modify: `src/shared/types.ts`
- Test: `test/server/launch-dirs.test.ts`

**Interfaces:**
- Consumes: `RawPane`（Task 2）
- Produces（`src/shared/types.ts`）：
  ```ts
  export type DirWarning = 'home' | 'root' | 'not_project' | null;
  export interface DirInfo { path: string; name: string; isGitRepo: boolean; warning: DirWarning }
  export interface DirListing extends DirInfo { parent: string | null; entries: Array<{ name: string; path: string; isGitRepo: boolean }>; truncated: boolean }
  ```
  `src/server/launch/dirs.ts`：
  ```ts
  export class DirError extends Error { constructor(readonly code: 'bad_path' | 'dir_not_found' | 'not_a_directory') }
  export async function inspectDir(input: string, home: string): Promise<DirInfo>;
  export async function gitRoot(path: string, home: string): Promise<string | null>;
  export async function browseDir(input: string, home: string): Promise<DirListing>;
  export function mainDirectory(panes: RawPane[], workspaceId: string): string | null;
  ```

- [ ] **Step 1: 写失败的测试**（临时目录里造 `home/code/demo/.git`、`home/code/plain`、`home/.hidden`、指向目录的符号链接）

```ts
it('resolves a directory and flags home, root and non-projects', async () => {
  expect(await inspectDir('~/code/demo', home)).toEqual({ path: join(home, 'code/demo'), name: 'demo', isGitRepo: true, warning: null });
  expect((await inspectDir(join(home, 'code/demo/src'), home)).warning).toBeNull();      // 在仓库里
  expect((await inspectDir(join(home, 'code/plain'), home)).warning).toBe('not_project');
  expect((await inspectDir('~', home)).warning).toBe('home');
  expect((await inspectDir('/', home)).warning).toBe('root');
});
it('rejects bad input', async () => {
  await expect(inspectDir('code/demo', home)).rejects.toMatchObject({ code: 'bad_path' });
  await expect(inspectDir('/x\0y', home)).rejects.toMatchObject({ code: 'bad_path' });
  await expect(inspectDir(join(home, 'nope'), home)).rejects.toMatchObject({ code: 'dir_not_found' });
  await expect(inspectDir(join(home, 'code/demo/README.md'), home)).rejects.toMatchObject({ code: 'not_a_directory' });
});
it('lists visible subdirectories only, at most 200', async () => {
  for (let i = 0; i < 205; i++) mkdirSync(join(home, 'many', `d${String(i).padStart(3, '0')}`), { recursive: true });
  const many = await browseDir(join(home, 'many'), home);
  expect(many.entries).toHaveLength(200);
  expect(many.truncated).toBe(true);
  const top = await browseDir('~', home);
  expect(top.entries.map((e) => e.name)).toEqual(['code', 'link']);   // 无 .hidden、无文件；link 指向目录
  expect(top.parent).toBe(dirname(home));
  expect((await browseDir('/', home)).parent).toBeNull();
});
it('picks the most common pane directory of a workspace', () => {
  const p = (pane_id: string, cwd: string, focused = false, workspace_id = 'w1') => ({ pane_id, workspace_id, tab_id: 't', cwd, focused, agent: null });
  expect(mainDirectory([p('w1:p1', '/a'), p('w1:p2', '/b'), p('w1:p3', '/b'), p('w2:p1', '/a', false, 'w2')], 'w1')).toBe('/b');
  expect(mainDirectory([p('w1:p1', '/a'), p('w1:p2', '/b', true)], 'w1')).toBe('/b');   // 并列取焦点窗格
  expect(mainDirectory([p('w1:p2', '/b'), p('w1:p1', '/a')], 'w1')).toBe('/a');          // 再并列取窗格号小的
  expect(mainDirectory([], 'w1')).toBeNull();
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/launch-dirs.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

`~`、`~/` 前缀按 `home` 展开；非绝对路径、含 NUL、长度超过 4096 抛 `bad_path`；`realpath` 后 `stat`。`gitRoot` 从目录往上找 `.git`（文件或目录都算），到 `/` 为止，最多 64 层。`browseDir` 用 `opendir`，跳过 `.` 开头的名字，目录项是符号链接时 `stat` 判断是否目录，按 `localeCompare` 排序后截到 `BROWSE_MAX`。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/server/launch-dirs.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/launch/dirs.ts src/shared/types.ts test/server/launch-dirs.test.ts
git commit -m "feat(launch): directory inspection, browsing and workspace main directory"
```

---

### Task 6: 会话目录（Claude 和 Codex）

**Files:**
- Create: `src/server/launch/sessions.ts`
- Modify: `src/server/transcripts/codex.ts`（导出 `codexStateDb`）
- Test: `test/server/launch-sessions.test.ts`

**Interfaces:**
- Consumes: `Config`、`opaqueIdentity`、`parseClaudeRecords`、`isClaudePromptRecord`、`lastAssistantLine`、`FORMATS`、`resolveTranscriptFile`
- Produces:
  ```ts
  export interface SessionRecord { agent: 'claude' | 'codex'; id: string; path: string; cwd: string; title: string; lastActiveAt: number }
  export async function listClaudeSessions(projectsDir: string, now: number): Promise<SessionRecord[]>;
  export async function listCodexSessions(sessionsDir: string, now: number): Promise<SessionRecord[]>;
  export class SessionCatalog {
    constructor(opts: { config: Config; now?: () => number });
    all(): Promise<SessionRecord[]>;                 // 合并、按 lastActiveAt 倒序，缓存 CATALOG_TTL_MS
    token(r: SessionRecord): string;                 // opaqueIdentity('session', [r.agent, r.id, r.path])
    find(token: string): Promise<SessionRecord | null>;  // 先查缓存，查不到强制刷新一次
    lastMessage(r: SessionRecord): Promise<string>;  // 最后一条 agent 回复，截到 LAST_MESSAGE_MAX
    recentDirs(paneCwds: string[]): Promise<Array<{ path: string; lastUsedAt: number }>>;
  }
  // codex.ts
  export async function codexStateDb(root: string): Promise<string | null>;
  ```

- [ ] **Step 1: 写失败的测试**（全部用合成数据）

```ts
it('lists Claude sessions with cwd, newest custom or AI title, and the first prompt as fallback', async () => {
  // a.jsonl：首行带 cwd，含 user 提示「合成任务 A」，尾部两条 ai-title（取最后一条）和一条 custom-title（优先）
  // b.jsonl：无标题记录 → 标题为第一条提示
  // old.jsonl：mtime 40 天前 → 不列
  const list = await listClaudeSessions(projects, NOW);
  expect(list.map((s) => [s.id, s.cwd, s.title])).toEqual([
    [ID_A, '/repo/p', '自定义标题'],
    [ID_B, '/repo/q', '合成任务 B'],
  ]);
});
it('reads at most 500 Claude files, newest first', async () => {
  // 520 个最小合法文件，mtime 递增
  const list = await listClaudeSessions(projects, NOW);
  expect(list).toHaveLength(500);
  expect(list[0]!.id).toBe(newestId);
});
it('lists Codex user threads from the newest state database', async () => {
  // state_5.sqlite 和 state_6.sqlite；6 里：user 线程（name 空、title 空 → first_user_message）、subagent 线程、已归档线程、40 天前的线程
  const list = await listCodexSessions(sessionsDir, NOW);
  expect(list.map((s) => [s.agent, s.id, s.title])).toEqual([['codex', THREAD_ID, '合成首条消息']]);
  expect(list[0]!.path).toBe(realpathSync(rollout));
});
it('returns no Codex sessions when the state database is missing', async () => {
  expect(await listCodexSessions(emptySessionsDir, NOW)).toEqual([]);
});
it('issues opaque tokens and finds sessions by them', async () => {
  const catalog = new SessionCatalog({ config, now: () => NOW });
  const [first] = await catalog.all();
  const token = catalog.token(first!);
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(token).not.toContain(first!.id);
  expect(await catalog.find(token)).toEqual(first);
  expect(await catalog.find('0'.repeat(64))).toBeNull();
});
it('merges recent directories from history and panes, existing ones only', async () => {
  const dirs = await catalog.recentDirs([existingPaneDir, '/does/not/exist']);
  expect(dirs.map((d) => d.path)).toEqual([existingPaneDir, '/repo/p-real', '/repo/q-real']);  // 窗格目录 lastUsedAt = now 排最前
  expect(dirs.length).toBeLessThanOrEqual(30);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/launch-sessions.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

- Claude：只看 `projectsDir/<一层目录>/<UUID>.jsonl`（文件名去掉 `.jsonl` 必须是 UUID）；按 mtime 取 30 天内最新的 `CLAUDE_MAX_FILES` 个。每个文件读头 `HEAD_TAIL_BYTES`：第一条带字符串 `cwd` 的记录给出目录，`parseClaudeRecords` 解析出的第一条 `user` 条目给出备用标题；读尾 `HEAD_TAIL_BYTES`：最后一条 `type: 'custom-title'`（字段 `customTitle`）优先，其次最后一条 `type: 'ai-title'`（字段 `aiTitle`）。没有 `cwd` 的跳过。`lastActiveAt` = mtime。标题取第一行，截到 `TITLE_MAX`。
- Codex：`codexStateDb(sessionsDir)`；没有就返回 `[]`。只读打开，`SELECT id, rollout_path, cwd, name, title, first_user_message, recency_at_ms FROM threads WHERE archived = 0 AND thread_source = 'user' AND recency_at_ms >= ? ORDER BY recency_at_ms DESC LIMIT 500`。标题依次取 `name`、`title`、`first_user_message`。`resolveTranscriptFile(rollout_path, sessionsDir)` 为空的跳过。打开或查询失败返回 `[]`。
- `recentDirs`：窗格目录（`lastUsedAt = now`）+ 两种会话的 `cwd`（取各自最新的 `lastActiveAt`），按目录去重，`realpath` 失败的丢掉，按时间倒序取 `RECENT_DIRS_MAX`。
- `lastMessage`：`lastAssistantLine({ format, path, root }, FORMATS[format])`，失败返回空串。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/server/launch-sessions.test.ts test/server/codex.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/launch/sessions.ts src/server/transcripts/codex.ts test/server/launch-sessions.test.ts
git commit -m "feat(launch): catalog of recent Claude and Codex sessions"
```

---

### Task 7: 判断会话是否正在运行

**Files:**
- Modify: `src/server/agents/service.ts`
- Test: `test/server/agents.test.ts`

**Interfaces:**
- Produces: `AgentService.liveTranscripts(): Promise<{ running: Map<string, string>; unconfirmed: Array<{ paneId: string; kind: string; cwd: string }> }>`
  - `running`：对话记录真实路径 → 窗格 ID（复用 `ref()` 的缓存和定位逻辑）
  - `unconfirmed`：`claude`/`codex` 窗格里 `ref.format === null` 的那些

- [ ] **Step 1: 写失败的测试**

```ts
it('maps live agent panes to their transcript files', async () => {
  // fake herdr：w1:p1 claude（原生上报指向 sess-1.jsonl）、w1:p2 codex（无上报、两个同目录窗格 → 未确认）、w1:p3 codex 同目录
  const { running, unconfirmed } = await svc.liveTranscripts();
  expect(running.get(realpathSync(claudeFile))).toBe('w1:p1');
  expect(unconfirmed).toEqual([
    { paneId: 'w1:p2', kind: 'codex', cwd: '/repo/p' },
    { paneId: 'w1:p3', kind: 'codex', cwd: '/repo/p' },
  ]);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/agents.test.ts -t "maps live agent panes"`
Expected: FAIL（方法不存在）。

- [ ] **Step 3: 实现**：一次 `agent.list`，对每个 agent 调 `this.ref(a, all)`（并发上限沿用 `SUMMARY_CONCURRENCY`）。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/server/agents.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/agents/service.ts test/server/agents.test.ts
git commit -m "feat(agents): report which transcripts are open in live panes"
```

---

### Task 8: 启动器

**Files:**
- Create: `src/server/launch/launcher.ts`
- Modify: `test/helpers/fakeHerdr.ts`（若需要支持按调用改返回值）
- Test: `test/server/launcher.test.ts`

**Interfaces:**
- Consumes: `normalizePanes`、`normalizeCreated`（Task 2）；`LAUNCHABLE`（Task 4）；`HerdrClient`、`HerdrError`、`HerdrUnavailableError`
- Produces:
  ```ts
  export class LaunchError extends Error { constructor(readonly code: string, readonly status: number, readonly detail?: string) }
  export interface StartRequest { workspaceId: string; kind: LaunchKind; cwd: string; args: string[]; firstMessage: string | null; rootPaneId: string | null }
  // src/shared/types.ts
  export interface StartResult { paneId: string; state: 'ready' | 'blocked'; firstMessage: 'sent' | 'draft' | 'none' }
  export interface CreatedWorkspace { workspaceId: string; rootPaneId: string }
  export class Launcher {
    constructor(d: { herdr: HerdrClient; sleep?: (ms: number) => Promise<void>; now?: () => number; name?: (kind: LaunchKind) => string });
    panes(): Promise<RawPane[]>;
    createWorkspace(cwd: string, label: string): Promise<CreatedWorkspace>;
    startAgent(req: StartRequest): Promise<StartResult>;
  }
  ```

- [ ] **Step 1: 写失败的测试**（fake herdr 记录调用；`sleep` 注入为立即返回，`now` 注入为计数器）

```ts
it('creates a workspace without focus', async () => {
  expect(await launcher.createWorkspace('/repo/p', 'p')).toEqual({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
  expect(call('workspace.create')).toEqual({ cwd: '/repo/p', label: 'p', focus: false });
});
it('opens an unfocused tab, waits for the shell, then starts the agent', async () => {
  // process_info：前两次前台是 zsh 的子进程（shell 仍在加载），之后前台是 shell；pane.read 前两次内容变化，之后稳定
  const r = await launcher.startAgent({ workspaceId: 'w1', kind: 'codex', cwd: '/repo/p', args: [], firstMessage: null, rootPaneId: null });
  expect(r).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'none' });
  expect(call('tab.create')).toEqual({ workspace_id: 'w1', cwd: '/repo/p', focus: false });
  expect(order()).toEqual(['workspace.list', 'tab.create', 'pane.process_info', 'pane.read', 'pane.process_info', 'pane.read', 'pane.process_info', 'pane.read', 'agent.start']);
  expect(call('agent.start')).toMatchObject({ kind: 'codex', pane_id: 'w1:p9', args: [], timeout_ms: 40_000 });
  expect(call('agent.start').name).toMatch(/^codex-[a-f0-9]{6}$/);
});
it('refuses when the workspace no longer exists', async () => {
  await expect(launcher.startAgent({ ...req, workspaceId: 'w9' })).rejects.toMatchObject({ code: 'workspace_not_found', status: 404 });
  expect(calls('tab.create')).toHaveLength(0);
});
it('reuses the new workspace shell only when the directory matches', async () => {
  await launcher.startAgent({ ...req, workspaceId: 'w3', cwd: '/repo/p', rootPaneId: 'w3:p1' });
  expect(calls('tab.create')).toHaveLength(0);
  await launcher.startAgent({ ...req, workspaceId: 'w3', cwd: '/repo/other', rootPaneId: 'w3:p1' });
  expect(calls('tab.create')).toHaveLength(1);
});
it('sends the first message once the agent is ready', async () => {
  const r = await launcher.startAgent({ ...req, firstMessage: '合成消息' });
  expect(r.firstMessage).toBe('sent');
  expect(call('agent.prompt')).toEqual({ target: 'w1:p9', text: '合成消息' });
});
it('keeps the first message as a draft when the agent asks a question at startup', async () => {
  // agent.start → { error: { code: 'agent_not_ready' } }
  expect(await launcher.startAgent({ ...req, firstMessage: '合成消息' })).toEqual({ paneId: 'w1:p9', state: 'blocked', firstMessage: 'draft' });
  expect(calls('agent.prompt')).toHaveLength(0);
  expect(calls('tab.close')).toHaveLength(0);
});
it('closes the tab it opened when the agent fails to start', async () => {
  // agent.start → { error: { code: 'timeout' } }
  await expect(launcher.startAgent(req)).rejects.toMatchObject({ code: 'launch_failed', status: 502, detail: 'timeout' });
  expect(call('tab.close')).toEqual({ tab_id: 'w1:t9' });
});
it('never closes the new workspace shell on failure', async () => {
  await expect(launcher.startAgent({ ...req, workspaceId: 'w3', rootPaneId: 'w3:p1' })).rejects.toMatchObject({ code: 'launch_failed' });
  expect(calls('tab.close')).toHaveLength(0);
});
it('reports an unknown outcome and leaves the tab when the start request may have been delivered', async () => {
  // agent.start 不回复（客户端超时，possiblySent）
  await expect(launcher.startAgent(req)).rejects.toMatchObject({ code: 'launch_outcome_unknown', status: 504 });
  expect(calls('tab.close')).toHaveLength(0);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/launcher.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

- `startAgent`：`workspace.list` 不含 `workspaceId` → `LaunchError('workspace_not_found', 404)`。`rootPaneId` 非空时，从 `pane.list` 找到它：属于该工作区、`agent === null`、两边目录相同才复用（比较前两边都先 `realpath`，失败就用原值）；否则 `tab.create`。
- `waitForShell(paneId)`：每 250 ms 轮询一次，最多 `SHELL_WAIT_MS`。就绪条件：`pane.process_info` 的 `foreground_process_group_id === shell_pid`，**并且**本次 `pane.read {source: 'visible'}` 的文本非空且和上一次相同。超时后照样调用 `agent.start`（让 herdr 报错）。
- `agent.start` 的客户端超时设为 `AGENT_START_TIMEOUT_MS + 5000`。`HerdrError('agent_not_ready')` → `blocked`；`HerdrUnavailableError` 且 `possiblySent` → `launch_outcome_unknown`（504，不关标签页）；其他错误 → 关掉本次 `tab.create` 建的标签页（失败忽略）后抛 `launch_failed`（502，`detail` 为 herdr 错误码，超时为 `'timeout'`）。
- 首条消息：就绪后 `agent.prompt {target, text}`，成功 `sent`，失败 `draft`；`blocked` 时为 `draft`；没有消息为 `none`。
- agent 名称缺省 `${kind}-${randomBytes(3).toString('hex')}`。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/server/launcher.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/launch/launcher.ts src/shared/types.ts test/server/launcher.test.ts test/helpers/fakeHerdr.ts
git commit -m "feat(launch): start agents in unfocused herdr tabs"
```

---

### Task 9: 新建接口和接线

**Files:**
- Create: `src/server/http/launch-routes.ts`
- Modify: `src/server/main.ts`, `src/shared/types.ts`
- Test: `test/server/launch-routes.test.ts`

**Interfaces:**
- Consumes: Task 3–8 的全部产物；`requireSession`、`requireSameOrigin`、`textParam`、`PolicyError`、`isIdentity`、`OperationReceipts`
- Produces（`src/shared/types.ts`）：
  ```ts
  export interface LaunchOptions {
    home: string;
    agents: Array<{ kind: LaunchKind; label: string; resumable: boolean }>;
    recentDirs: Array<DirInfo & { lastUsedAt: number }>;
    workspaces: Array<{ workspaceId: string; label: string; mainDir: string | null }>;
  }
  export interface WorkspaceLaunchInfo { workspaceId: string; label: string; defaultDir: DirInfo; usedDirs: DirInfo[] }
  export interface SessionItem { token: string; agent: 'claude' | 'codex'; title: string; cwd: string; cwdName: string; lastActiveAt: number; runningPaneId: string | null; maybeRunningPaneId: string | null }
  export interface SessionList { here: SessionItem[]; other: SessionItem[] }
  export type StartResponse = StartResult | { state: 'running'; paneId: string };
  ```
  `launchRoutes(d: ApiDeps & { launch: { detector: AgentDetector; catalog: SessionCatalog; launcher: Launcher } }): FastifyPluginAsync`

  | 方法与路径（前缀 `/herdr/api/launch`） | 请求 | 响应 |
  |---|---|---|
  | `GET /options` | — | `LaunchOptions` |
  | `GET /dirs?path=` | `path` 缺省为家目录 | `DirListing`；`DirError` → 400 `{error: code}` |
  | `GET /workspaces/:workspaceId` | — | `WorkspaceLaunchInfo`；工作区不存在 → 404 `workspace_not_found` |
  | `GET /workspaces/:workspaceId/sessions?q=` | `q` ≤ 100 字 | `SessionList` |
  | `GET /sessions/:token` | — | `{ lastMessage: string }`；找不到 → 404 `session_not_found` |
  | `POST /workspaces` | `{ cwd, label }` | `CreatedWorkspace` |
  | `POST /workspaces/:workspaceId/agents` | `{ kind, cwd?, session?, firstMessage?, rootPaneId? }` | `StartResponse` |

- [ ] **Step 1: 写失败的测试**（沿用 `api-routes.test.ts` 的 `setup` 写法：临时 `claudeProjects`/`codexSessions`，fake herdr 增加 `pane.list`、`workspace.create`、`tab.create`、`tab.close`、`agent.start`；`detector` 用 `override: ['claude', 'codex', 'agy']`；HOME 指向临时目录）

```ts
it('requires login and same origin', async () => {
  expect((await app.inject({ url: '/herdr/api/launch/options' })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/herdr/api/launch/workspaces', headers: { cookie }, payload: { cwd: dir, label: 'p' } })).statusCode).toBe(403);
});
it('lists agents, recent directories and workspace main directories', async () => {
  const o = (await get('/options')).json();
  expect(o.agents.map((a: { kind: string }) => a.kind)).toEqual(['claude', 'codex', 'agy']);
  expect(o.agents.find((a: { kind: string }) => a.kind === 'agy').resumable).toBe(false);
  expect(o.workspaces).toEqual([{ workspaceId: 'w1', label: 'p', mainDir: repoDir }]);
});
it('defaults to the main directory, or home when the workspace has no panes', async () => {
  const w1 = (await get('/workspaces/w1')).json();
  expect(w1).toMatchObject({ workspaceId: 'w1', label: 'p', defaultDir: { path: repoDir, warning: null } });
  expect(w1.usedDirs.map((d: DirInfo) => d.path)).toEqual([repoDir]);
  const w2 = (await get('/workspaces/w2')).json();   // w2 没有窗格
  expect(w2.defaultDir).toMatchObject({ path: home, warning: 'home' });
  expect((await get('/workspaces/w9')).json()).toEqual({ error: 'workspace_not_found' });
});
it('groups sessions of this workspace first and marks running ones', async () => {
  const s = (await get('/workspaces/w1/sessions')).json();
  expect(s.here.map((i: SessionItem) => i.title)).toEqual(['合成任务 A']);
  expect(s.here[0].runningPaneId).toBe('w1:p1');
  expect(s.other.map((i: SessionItem) => i.cwdName)).toEqual(['q']);
  expect(JSON.stringify(s)).not.toContain(SESSION_ID_A);   // 不泄露真实会话 ID
});
it('creates a workspace once per operation id and audits it', async () => {
  const send = () => post('/workspaces', { cwd: dir, label: 'demo' }, OP);
  expect((await send()).json()).toEqual({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
  expect((await send()).json()).toEqual({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
  expect(sent('workspace.create')).toHaveLength(1);
  expect(audit(stateDir).at(-1)).toEqual(expect.objectContaining({ action: 'create_workspace', workspaceId: 'w3', outcome: 'done' }));
  expect(readFileSync(join(stateDir, 'audit.log'), 'utf8')).not.toContain(dir);
});
it('starts one agent for concurrent retries of the same operation', async () => {
  // agent.start 延迟 200 ms 才回复
  const [a, b] = await Promise.all([post('/workspaces/w1/agents', { kind: 'codex', cwd: dir }, OP), post('/workspaces/w1/agents', { kind: 'codex', cwd: dir }, OP)]);
  expect(a.json()).toEqual(b.json());
  expect(sent('agent.start')).toHaveLength(1);
});
it('resumes a session with generated arguments in its own directory', async () => {
  const token = (await get('/workspaces/w1/sessions')).json().other[0].token;
  await post('/workspaces/w1/agents', { kind: 'claude', session: token }, OP);
  expect(sent('tab.create')[0]).toMatchObject({ cwd: realpathSync(qDir) });
  expect(sent('agent.start')[0]).toMatchObject({ kind: 'claude', args: ['--resume', SESSION_ID_B] });
});
it('opens the running pane instead of resuming a session twice', async () => {
  const token = (await get('/workspaces/w1/sessions')).json().here[0].token;
  expect((await post('/workspaces/w1/agents', { kind: 'claude', session: token }, OP)).json()).toEqual({ state: 'running', paneId: 'w1:p1' });
  expect(sent('tab.create')).toHaveLength(0);
});
it('refuses to resume when the session directory is gone', async () => {
  rmSync(qDir, { recursive: true });
  const res = await post('/workspaces/w1/agents', { kind: 'claude', session: tokenB }, OP);
  expect(res.statusCode).toBe(409);
  expect(res.json()).toEqual({ error: 'session_dir_missing' });
  expect(sent('tab.create')).toHaveLength(0);
});
it('rejects unknown kinds, resume for Antigravity, bad labels and unknown sessions', async () => {
  expect((await post('/workspaces/w1/agents', { kind: 'gemini', cwd: dir }, OP2)).json()).toEqual({ error: 'agent_unavailable' });
  expect((await post('/workspaces/w1/agents', { kind: 'agy', session: tokenB }, OP3)).statusCode).toBe(400);
  expect((await post('/workspaces', { cwd: dir, label: '' }, OP4)).statusCode).toBe(400);
  expect((await post('/workspaces/w1/agents', { kind: 'claude', session: '0'.repeat(64) }, OP5)).json()).toEqual({ error: 'session_not_found' });
});
it('rejects a directory that does not exist', async () => {
  const res = await post('/workspaces/w1/agents', { kind: 'codex', cwd: join(dir, 'nope') }, OP6);
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({ error: 'dir_not_found' });
});
it('returns the last reply of a session for the confirmation sheet', async () => {
  expect((await get(`/sessions/${tokenB}`)).json()).toEqual({ lastMessage: '合成回复 B' });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/server/launch-routes.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

- 插件自己 `addHook('preHandler', requireSession(d))` 和 `requireSameOrigin(d.config)`；回执用单独的文件 `join(dataDir, 'launch-receipts.json')`，锁键：新建工作区为 `ws:new`，新建 agent 为 `ws:<workspaceId>`；指纹 `opaqueIdentity('launch', [route, workspaceId, body])`；`x-herdr-operation` 格式校验同 `api-routes.ts`。
- `label`：去掉首尾空白后 1–`LABEL_MAX` 个字符，不含控制字符。`kind` 必须在 `detector.available()` 里，否则 409 `agent_unavailable`。`session` 必须 `isIdentity`；`catalog.find` 为空 → 404 `session_not_found`；`record.agent !== kind` 或 `kind === 'agy'` → 400 `bad_request`；目录用 `inspectDir(record.cwd)`，失败 → 409 `session_dir_missing`。恢复前再查一次 `liveTranscripts().running`，命中就返回 `{ state: 'running', paneId }`。参数由 `LAUNCHABLE[kind].resumeArgs(record.id)` 生成。`firstMessage` 用 `textParam(..., 8000, { multiline: true })`。
- `sessions` 分组：会话 `cwd` 等于该工作区某个窗格的 cwd，或两者 `gitRoot` 相同 → `here`，否则 `other`；`q` 对标题和目录名做不区分大小写的子串匹配；每组最多 `SESSIONS_PER_GROUP`。`maybeRunningPaneId`：会话没在 `running` 里，但 `unconfirmed` 里有同类、同目录的窗格时，填那个窗格 ID。
- `options.recentDirs` 每项用 `inspectDir` 补齐 `DirInfo`（失败的丢掉）。
- `GET /workspaces/:id`：`usedDirs` = 该工作区窗格的 cwd 去重后逐个 `inspectDir`（失败的丢掉）；`defaultDir` = `inspectDir(mainDirectory(...) ?? home)`；`mainDirectory` 指向的目录已不存在时也退回家目录。`options.workspaces[].mainDir` 用同一个函数。
- 错误映射：`LaunchError` → `status` + `{ error: code, detail? }`；`DirError` → 400；`PolicyError` → 400；`HerdrUnavailableError` → 503 `herdr_unavailable`。
- 审计：`create_workspace`（`workspaceId`、`outcome`）、`start_agent`（`workspaceId`、`paneId`、`kind`、`resume`、`outcome`：成功 `done`，`launch_outcome_unknown` 记 `unknown`，其余失败 `failed`）。
- `main.ts`：`buildDeps` 增加 `launch: { detector: new AgentDetector({ override: config.launch.agents }), catalog: new SessionCatalog({ config }), launcher: new Launcher({ herdr }) }`；`startServer` 里 `deps.launch.detector.warm()`，插件列表加 `launchRoutes(deps)`。

- [ ] **Step 4: 运行全部测试**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/server/http/launch-routes.ts src/server/main.ts src/shared/types.ts test/server/launch-routes.test.ts
git commit -m "feat(launch): API for creating workspaces and starting agents"
```

---

### Task 10: 前端接线：路由、接口、交接、输入框草稿

**Files:**
- Modify: `src/web/router.ts`, `src/web/api.ts`, `src/web/components/Composer.tsx`
- Create: `src/web/launch-handoff.ts`, `src/web/launch-prefs.ts`
- Test: `test/web/router.test.ts`, `test/web/api.test.ts`, `test/web/composer.test.tsx`, `test/web/launch-handoff.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // router.ts
  Route |= { name: 'new-workspace' } | { name: 'new-agent'; workspaceId: string; rootPaneId: string | null };
  export function newAgentHash(workspaceId: string, rootPaneId?: string): string;   // '#/workspace/w3/new' 或 '#/workspace/w3/new?root=w3%3Ap1'
  export const NEW_WORKSPACE_HASH = '#/new-workspace';
  // api.ts
  api.launchOptions(): Promise<LaunchOptions>;
  api.dirs(path?: string): Promise<DirListing>;
  api.workspaceLaunch(workspaceId: string): Promise<WorkspaceLaunchInfo>;
  api.sessions(workspaceId: string, q?: string): Promise<SessionList>;
  api.sessionDetail(token: string): Promise<{ lastMessage: string }>;
  api.createWorkspace(cwd: string, label: string): Promise<CreatedWorkspace>;
  api.startAgent(workspaceId: string, body: { kind: LaunchKind; cwd?: string; session?: string; firstMessage?: string; rootPaneId?: string }): Promise<StartResponse>;
  export function launchErrorText(e: unknown): string;
  // launch-handoff.ts
  export function setHandoff(paneId: string, h: { notice: string; draft: string | null }): void;
  export function takeHandoff(paneId: string): { notice: string; draft: string | null } | null;   // 取一次即清除
  // launch-prefs.ts
  export function lastTab(): 'resume' | 'new';  export function saveLastTab(t: 'resume' | 'new'): void;
  export function lastKind(): LaunchKind | null; export function saveLastKind(k: LaunchKind): void;
  // Composer
  initialText?: string
  ```

- [ ] **Step 1: 写失败的测试**

```ts
// router.test.ts
expect(parseRoute('#/new-workspace')).toEqual({ name: 'new-workspace' });
expect(parseRoute('#/workspace/w3/new')).toEqual({ name: 'new-agent', workspaceId: 'w3', rootPaneId: null });
expect(parseRoute('#/workspace/w3/new?root=w3%3Ap1')).toEqual({ name: 'new-agent', workspaceId: 'w3', rootPaneId: 'w3:p1' });
expect(newAgentHash('w3', 'w3:p1')).toBe('#/workspace/w3/new?root=w3%3Ap1');
// api.test.ts
it('sends launch writes with an operation id, a long timeout and one retry with the same id', async () => {
  // 第一次 fetch 抛网络错误，第二次成功
  await api.startAgent('w1', { kind: 'codex', cwd: '/repo/p' });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [h1, h2] = fetchMock.mock.calls.map((c) => new Headers(c[1].headers).get('x-herdr-operation'));
  expect(h1).toMatch(/^[a-f0-9-]{36}$/);
  expect(h2).toBe(h1);
});
it('explains launch errors in Chinese', () => {
  expect(launchErrorText(new ApiError(409, 'session_dir_missing'))).toBe('这个会话的目录已经不存在，无法恢复');
  expect(launchErrorText(new ApiError(504, 'launch_outcome_unknown'))).toBe('启动结果未确认，请回首页看看是否已经建好');
});
// composer.test.tsx
it('starts with the initial text', () => {
  const { getByRole } = render(<Composer onSend={vi.fn()} initialText="合成草稿" />);
  expect((getByRole('textbox') as HTMLTextAreaElement).value).toBe('合成草稿');
});
// launch-handoff.test.ts
it('hands over once', () => {
  setHandoff('w1:p9', { notice: '已在电脑上「p」工作区新开标签页', draft: null });
  expect(takeHandoff('w1:p9')).toEqual({ notice: '已在电脑上「p」工作区新开标签页', draft: null });
  expect(takeHandoff('w1:p9')).toBeNull();
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/web/router.test.ts test/web/api.test.ts test/web/composer.test.tsx test/web/launch-handoff.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

`api.ts` 新增 `launchPost<T>(path, body)`：总是带新的 `x-herdr-operation`，`signal: AbortSignal.timeout(70_000)`，遇到 `OfflineError` 用同一个 ID 重试一次。`launchErrorText` 覆盖 `workspace_not_found`、`agent_unavailable`、`session_not_found`、`session_dir_missing`、`dir_not_found`、`not_a_directory`、`bad_path`、`launch_failed`（带 `detail` 时为「启动失败：<detail>」）、`launch_outcome_unknown`、`operation_busy`、`herdr_unavailable`、离线。`ApiError` 的构造函数改为 `(status: number, code: string, detail?: string)`，`apiFetch` 把响应里的 `detail` 传进去。`launch-prefs.ts` 用 `localStorage`，键 `herdr-web:new-agent-tab`、`herdr-web:new-agent-kind`，读失败返回默认值（`'new'`、`null`）。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/web && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/web/router.ts src/web/api.ts src/web/components/Composer.tsx src/web/launch-handoff.ts src/web/launch-prefs.ts test/web
git commit -m "feat(web): routes, API calls and handoff for launching agents"
```

---

### Task 11: 首页入口、新建工作区页、目录选择组件

**Files:**
- Modify: `src/web/pages/AgentList.tsx`, `src/web/app.tsx`, `src/web/styles/app.css`
- Create: `src/web/pages/NewWorkspace.tsx`, `src/web/components/DirPicker.tsx`
- Test: `test/web/agent-list.test.tsx`, `test/web/new-workspace.test.tsx`, `test/web/dir-picker.test.tsx`

**Interfaces:**
- Consumes: Task 10 的 `api.*`、`newAgentHash`、`NEW_WORKSPACE_HASH`
- Produces:
  ```ts
  export function DirPicker(props: {
    title: string;
    usedDirs?: DirInfo[];                                   // 「这个工作区用过的」
    recentDirs: Array<DirInfo & { lastUsedAt: number }>;   // 「最近用过」
    taken?: Map<string, { workspaceId: string; label: string }>;  // 「已有工作区」
    value: string | null;
    onPick(dir: DirInfo): void;
    onTaken?(workspaceId: string): void;
    onClose(): void;
  }): JSX.Element;
  export function NewWorkspace(): JSX.Element;
  ```

- [ ] **Step 1: 写失败的测试**

```tsx
// agent-list.test.tsx
it('opens new workspace from the header and new agent from a workspace', () => {
  const { getByLabelText } = render(<AgentList {...props} snapshot={snapshot()} />);
  fireEvent.click(getByLabelText('新建工作区'));
  expect(location.hash).toBe('#/new-workspace');
  fireEvent.click(getByLabelText('在 my-project 新建 agent'));
  expect(location.hash).toBe('#/workspace/w1/new');
});
// dir-picker.test.tsx
it('lists used, recent and browsed directories and warns about broad ones', async () => {
  // api.dirs mock：~ 下有 code（git 否）、demo（git 是）
  const onPick = vi.fn();
  const { getByText, findByText } = render(<DirPicker title="更换目录" usedDirs={[demo]} recentDirs={[plainRecent]} value={demo.path} onPick={onPick} onClose={vi.fn()} />);
  expect(getByText('这个工作区用过的')).toBeTruthy();
  expect(getByText('最近用过')).toBeTruthy();
  fireEvent.click(getByText('浏览其他目录 ›'));
  expect(await findByText('git')).toBeTruthy();
  expect(getByText(/家目录/)).toBeTruthy();        // 当前在 ~，显示范围提醒
  fireEvent.click(getByText('选择 ~'));
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ warning: 'home' }));
});
it('sends a taken directory to its workspace', () => {
  const onTaken = vi.fn();
  const { getByText } = render(<DirPicker title="t" recentDirs={[demoRecent]} taken={new Map([[demo.path, { workspaceId: 'w1', label: 'demo' }]])} value={null} onPick={vi.fn()} onTaken={onTaken} onClose={vi.fn()} />);
  expect(getByText('已有工作区')).toBeTruthy();
  fireEvent.click(getByText('demo'));
  expect(onTaken).toHaveBeenCalledWith('w1');
});
// new-workspace.test.tsx
it('fills the name from the directory and continues to new agent with the root pane', async () => {
  // api.launchOptions → recentDirs [notes-app]；api.createWorkspace → { workspaceId: 'w3', rootPaneId: 'w3:p1' }
  const { findByText, getByDisplayValue, getByText } = render(<NewWorkspace />);
  fireEvent.click(await findByText('notes-app'));
  expect(getByDisplayValue('notes-app')).toBeTruthy();
  fireEvent.click(getByText('创建，并在里面新建 agent'));
  await waitFor(() => expect(location.hash).toBe('#/workspace/w3/new?root=w3%3Ap1'));
});
it('keeps an edited name and returns home after creating only the workspace', async () => {
  // 改名为「笔记」后选别的目录，名称不再被覆盖；点「只创建工作区」→ '#/'
});
it('shows the reason when creation fails and keeps the form', async () => {
  // createWorkspace 抛 ApiError(400, 'dir_not_found') → 显示「目录不存在」，名称和选择保留
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/web/agent-list.test.tsx test/web/dir-picker.test.tsx test/web/new-workspace.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现**

- `AgentList`：右上角在主题按钮前加 `<button class="lh-action plus" aria-label="新建工作区">`；每个工作区标题行数字后加 `<button class="ws-add" aria-label={\`在 ${g.label} 新建 agent\`}>＋</button>`。
- `DirPicker`：两层视图（列表 / 浏览）。浏览视图顶部是面包屑，列表项点「›」进入，底部按钮「选择 <路径>」；`warning` 非空时底部显示提醒条：`home`「这是家目录，范围很大，建议选具体项目」，`root`「这是根目录，范围很大，建议选具体项目」，`not_project`「这里不在 git 项目里，agent 默认能改动整个目录」。截断时显示「只显示前 200 个」。
- `NewWorkspace`：顶部返回；目录列表（`recentDirs`，`taken` 由 `options.workspaces` 的 `mainDir` 构成）+「浏览其他目录 ›」；名称输入框（未手动编辑时跟随目录名）；两个按钮；提交中按钮禁用并显示「正在创建…」；失败显示 `launchErrorText`。
- `app.tsx`：`new-workspace` → `<NewWorkspace />`，`new-agent` → `<NewAgent ... />`（Task 12 实现，本任务先放一个占位组件文件 `NewAgent.tsx` 只渲染标题，Task 12 替换）。
- `app.css`：只加本组件的类，沿用草图样式。

- [ ] **Step 4: 运行**

Run: `npx vitest run test/web && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/web test/web
git commit -m "feat(web): new workspace page, directory picker and home entries"
```

---

### Task 12: 新建 agent 页（新任务 / 接着做）和启动后的对话页

**Files:**
- Create/Replace: `src/web/pages/NewAgent.tsx`
- Create: `src/web/components/ResumeSheet.tsx`
- Modify: `src/web/pages/AgentDetail.tsx`, `src/web/app.tsx`, `src/web/styles/app.css`
- Test: `test/web/new-agent.test.tsx`, `test/web/agent-detail.test.tsx`

**Interfaces:**
- Consumes: Task 10、11 的全部产物
- Produces: `NewAgent(props: { workspaceId: string; rootPaneId: string | null })`；`ResumeSheet(props: { item: SessionItem; workspaceLabel: string; onConfirm(): Promise<void>; onOpenPane(paneId: string): void; onClose(): void })`

- [ ] **Step 1: 写失败的测试**

```tsx
it('starts a new task with the default directory and hands over to the chat page', async () => {
  // workspaceLaunch → { label: 'demo', defaultDir: demo, usedDirs: [demo] }；launchOptions.agents → claude/codex/agy
  // startAgent → { paneId: 'w1:p9', state: 'ready', firstMessage: 'sent' }
  const { findByText, getByText, getByPlaceholderText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
  expect(await findByText('demo 工作区')).toBeTruthy();
  fireEvent.click(getByText('Codex'));
  fireEvent.input(getByPlaceholderText('启动后自动发给 agent…'), { target: { value: '合成任务' } });
  fireEvent.click(getByText('启动 Codex'));
  await waitFor(() => expect(location.hash).toBe('#/agent/w1%3Ap9'));
  expect(startAgent).toHaveBeenCalledWith('w1', { kind: 'codex', cwd: demo.path, firstMessage: '合成任务' });
  expect(takeHandoff('w1:p9')).toEqual({ notice: '已在电脑上「demo」工作区新开标签页', draft: null });
  expect(saveLastKind).toHaveBeenCalledWith('codex');
});
it('passes the new workspace shell along', async () => {
  render(<NewAgent workspaceId="w3" rootPaneId="w3:p1" />);
  // 点击启动后：startAgent 的 body 含 rootPaneId: 'w3:p1'
});
it('puts the first message back as a draft when the agent asks at startup', async () => {
  // startAgent → { paneId: 'w1:p9', state: 'blocked', firstMessage: 'draft' } → takeHandoff 的 draft === '合成任务'
});
it('disables the start button while starting and shows the failure reason', async () => {
  // startAgent 挂起 → 按钮文字「正在启动…」且 disabled；之后 reject ApiError(502,'launch_failed','timeout') → 显示「启动失败：timeout」，输入保留
});
it('lists sessions of this workspace first and opens a running one directly', async () => {
  // sessions → here: [running(runningPaneId 'w2:p4'), idle], other: [other]
  const { findByText, getByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
  fireEvent.click(await findByText('接着做'));
  expect(getByText('这个工作区的目录')).toBeTruthy();
  expect(getByText('其他目录')).toBeTruthy();
  fireEvent.click(getByText('运行中'));
  expect(location.hash).toBe('#/agent/w2%3Ap4');
});
it('confirms before resuming and warns about an unconfirmed pane', async () => {
  // idle 项 maybeRunningPaneId 'w1:p5'；sessionDetail → { lastMessage: '合成回复' }
  fireEvent.click(getAllByText('恢复')[0]);
  expect(await findByText('合成回复')).toBeTruthy();
  expect(getByText(/可能就是它/)).toBeTruthy();
  fireEvent.click(getByText('恢复并打开'));
  await waitFor(() => expect(startAgent).toHaveBeenCalledWith('w1', { kind: 'claude', session: TOKEN }));
});
it('follows a running answer from the server', async () => {
  // startAgent → { state: 'running', paneId: 'w2:p4' } → 跳到 '#/agent/w2%3Ap4'，不写交接
});
it('searches on the server after typing stops', async () => {
  // 输入「导出」，300 ms 后调用 api.sessions('w1', '导出') 一次
});
// agent-detail.test.tsx
it('shows the launch notice and fills the composer from the handoff', async () => {
  setHandoff('w1:p1', { notice: '已在电脑上「p」工作区新开标签页', draft: '合成草稿' });
  // 渲染 AgentDetail → 出现提示条；输入框初始值为「合成草稿」；提示条可点 × 关闭
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run test/web/new-agent.test.tsx test/web/agent-detail.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现**

- 页头：返回按钮、「新建 agent」、下一行「<label> 工作区」；两栏分段控件，初始为 `lastTab()`，切换时 `saveLastTab`。
- 新任务：agent 选项来自 `launchOptions().agents`（为空时显示「没有检测到可用的 agent」，不显示启动按钮）；默认选 `lastKind()`（不在列表里则取第一个）。目录行显示 `defaultDir`，有 `warning` 时下面显示同 Task 11 的提醒文案；「更换 ›」打开 `DirPicker`（`usedDirs`、`recentDirs`）。第一条消息 textarea，占位「启动后自动发给 agent…」。底部说明「在「<label>」工作区新开标签页」和按钮「启动 <显示名>」。
- 接着做：搜索框（输入停止 300 ms 后请求）；两组列表；没有会话时显示「最近 30 天没有可恢复的会话」。「运行中」项点击直接跳转。其他项打开 `ResumeSheet`：显示 agent、完整目录、相对时间、最后一条（打开时请求 `sessionDetail`，加载中显示「…」）、「在「<label>」工作区新开标签页，不抢电脑上的焦点」；有 `maybeRunningPaneId` 时加警告行「这个目录里有一个无法确认会话的窗格，可能就是它」和按钮「打开那个窗格」。
- 启动结果：`running` → 直接跳转；`ready`/`blocked` → `setHandoff(paneId, { notice, draft: firstMessage === 'draft' ? 文本 : null })` 后跳转。
- `AgentDetail`：挂载时 `takeHandoff(paneId)`；有 `notice` 就在顶部显示可关闭的提示条；`draft` 传给 `Composer` 的 `initialText`。

- [ ] **Step 4: 运行全部测试**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/web test/web
git commit -m "feat(web): new agent page with new task and resume"
```

---

### Task 13: 文档和真机验证

**Files:**
- Modify: `README.md`, `README.en.md`

- [ ] **Step 1: README 加「在手机上新建工作区和 agent」一节**：两个入口；只支持 Claude、Codex、Antigravity；「接着做」只列 Claude 和 Codex 最近 30 天的会话；网关用登录 shell 检测已安装的 agent，检测不可靠时可在 `config.toml` 写 `[launch] agents = [...]`；新标签页不抢焦点。英文版同步。只用占位路径。

- [ ] **Step 2: 构建并跑完整检查**

Run: `npm run build && npm test && npm run typecheck && bash scripts/check-leaks.sh`
Expected: 全部通过，泄露检查无输出。

- [ ] **Step 3: 真机验证（先征得用户同意，因为会在用户正在用的 herdr 里建工作区和标签页）**

用户同意后：重启网关；在手机上新建一个临时工作区（目录用 `/tmp` 下的临时目录）→ 启动 Codex 新任务（带第一条消息）→ 回首页确认出现 → 在该工作区「接着做」里恢复一个 Claude 会话 → 在电脑上确认焦点没有被切走 → 最后由用户在电脑上关掉临时工作区。记录结果。

- [ ] **Step 4: 提交**

```bash
git add README.md README.en.md
git commit -m "docs: creating workspaces and agents from the phone"
```
