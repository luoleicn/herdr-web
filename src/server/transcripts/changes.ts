// 「改动」页的「本轮」：这一轮 agent 用编辑工具改了什么、最后一次测试和构建的结果、哪些改动值得留意。
// 只读对话记录（往回最多 8 MiB），不读磁盘上的项目文件。
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChangeGroup, ChangeRisk, CheckRun, FileDiff, TurnChanges } from '../../shared/types.js';
import { CHANGE_RISKS } from '../../shared/types.js';
import { agyToolEvents } from './agy.js';
import { agyFileDiff, claudeFileDiff, clipDiffs, codexFileChanges } from './diffs.js';
import { openTranscript, type TranscriptFile } from './file.js';
import { FORMATS, scanBackward } from './paging.js';

type Obj = Record<string, unknown>;

export interface ChangeScope {
  /** agent 的工作目录：在它外面的改动要提醒。 */
  cwd: string;
  home: string;
}

const SCAN_BYTES = 8 * 1024 * 1024;
const TURN_DIFF_CHARS = 300_000;
const WHY_CHARS = 80;
const COMMAND_CHARS = 300;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

const DEPS = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock',
  'requirements.txt', 'pyproject.toml', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'uv.lock', 'setup.py', 'setup.cfg',
  'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
]);
const SECRET_FILE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.git-credentials|id_(rsa|ed25519|ecdsa)(\.pub)?|credentials(\.\w+)?|.*\.(pem|key|p12|pfx))$/;
const SAMPLE = /\.(example|sample|template)$/;
const OPS_PATH = /(^|\/)(\.github\/workflows|\.gitlab-ci|nginx|systemd)(\/|\.|$)/;
const OPS_FILE = /^(Dockerfile.*|.*compose\.ya?ml|.*\.(service|timer|socket)|crontab|sshd_config|Caddyfile|Procfile)$/;
const SECRET_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})/,
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token|token)\b["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i,
];
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;
const TEST_DECL = /^\s*((it|test|describe)(\.\w+)?\s*\(|def test_|func Test)/;
const TEST_SKIP = /\b(it|test|describe)\.(skip|only|todo)\s*\(|\bx(it|describe|test)\s*\(|@pytest\.mark\.skip|\bt\.Skip\(|#\[ignore\]/;

/** 名字像密钥或凭证的文件；示例文件不算。 */
export function isSecretFile(path: string): boolean {
  const name = basename(path);
  return SECRET_FILE.test(name) && !SAMPLE.test(name);
}

/** 值得多看一眼的改动，按 CHANGE_RISKS 的顺序。 */
export function risksOf(diff: FileDiff, scope: ChangeScope): ChangeRisk[] {
  const found = new Set<ChangeRisk>();
  const paths = diff.to ? [diff.path, diff.to] : [diff.path];
  const lines = diff.hunks.flatMap((h) => h.lines);
  const added = lines.filter((l) => l[0] === '+').map((l) => l.slice(1));
  const removed = lines.filter((l) => l[0] === '-').map((l) => l.slice(1));
  if (diff.op === 'delete') found.add('delete');
  for (const path of paths) {
    const name = basename(path);
    const resolved = isAbsolute(path) ? path : isAbsolute(scope.cwd) ? resolve(scope.cwd, path) : null;
    const ownNotes = resolved !== null && ['.claude', '.codex', '.gemini'].some((d) => inside(`${scope.home}/${d}`, resolved));
    const scratch = resolved !== null && ['/tmp', tmpdir()].some((d) => inside(d, resolved));
    if (resolved !== null && isAbsolute(scope.cwd) && !inside(scope.cwd, resolved) && !ownNotes && !scratch) found.add('outside');
    if (DEPS.has(name) || /^requirements.*\.txt$/.test(name)) found.add('deps');
    if (isSecretFile(path)) found.add('secretFile');
    if (OPS_PATH.test(path) || OPS_FILE.test(name)) found.add('ops');
    if (TEST_FILE.test(path)) {
      const decls = (ls: string[]) => ls.filter((l) => TEST_DECL.test(l)).length;
      if (decls(removed) > decls(added) || added.some((l) => TEST_SKIP.test(l))) found.add('tests');
    }
  }
  if (added.some((l) => SECRET_TEXT.some((re) => re.test(l)))) found.add('secret');
  return CHANGE_RISKS.filter((r) => found.has(r));
}

const TEST_CMD = /^(npx\s+|python3?\s+-m\s+)?((npm|pnpm|yarn|bun)\s+(run\s+)?test\b|vitest\b|jest\b|pytest\b|cargo\s+(nextest|test)\b|go\s+test\b|make\s+test\b|ctest\b|mvn\s+test\b|\.?\/?gradlew?\s+test\b)/;
const BUILD_CMD = /^(npx\s+)?((npm|pnpm|yarn|bun)\s+run\s+(build|typecheck|lint|check)\b|tsc\b|vite\s+build\b|cargo\s+(build|check|clippy)\b|go\s+(build|vet)\b|make\s*$|make\s+(all|build)\b)/;

/** 一条命令里哪几段是在跑测试或构建（不看 grep、echo 之类命令的参数）。 */
export function checkKinds(command: string): Array<CheckRun['kind']> {
  const kinds = new Set<CheckRun['kind']>();
  for (const part of command.split(/;|&&|\|\||\||\n/)) {
    const seg = part.trim().replace(/^(\w+=\S*\s+)+/, '').replace(/^(time|env)\s+/, '');
    if (TEST_CMD.test(seg)) kinds.add('test');
    if (BUILD_CMD.test(seg)) kinds.add('build');
  }
  return (['test', 'build'] as const).filter((k) => kinds.has(k));
}

function lastNumber(text: string, re: RegExp): number | null {
  const all = [...text.matchAll(re)];
  return all.length ? Number(all.at(-1)![1]) : null;
}

/** 测试输出里最后出现的「N passed」和「N failed」。 */
export function testCounts(output: string): { passed: number | null; failed: number | null } {
  return { passed: lastNumber(output, /(\d+) passed/g), failed: lastNumber(output, /(\d+) failed/g) };
}

function clipCommand(command: string): string {
  const oneLine = command.replace(/\s+/g, ' ').trim();
  return oneLine.length > COMMAND_CHARS ? `${oneLine.slice(0, COMMAND_CHARS)}…` : oneLine;
}

function check(kind: CheckRun['kind'], command: string, exitedOk: boolean, output: string): CheckRun {
  const counts = kind === 'test' ? testCounts(output) : { passed: null, failed: null };
  return { kind, command: clipCommand(command), ok: exitedOk && !(counts.failed !== null && counts.failed > 0), ...counts };
}

/** agent 说明的第一句：去掉 Markdown 记号，过长截断。 */
function firstSentence(markdown: string): string | null {
  const line = markdown.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return null;
  const plain = line.replace(/^(#+|[-*>]|\d+\.)\s+/, '').replace(/\*\*|__|`/g, '').trim();
  const sentence = /^.*?[。！？!?]|^.*?\.(\s|$)/.exec(plain)?.[0].trim() ?? plain;
  return sentence.length > WHY_CHARS ? `${sentence.slice(0, WHY_CHARS)}…` : sentence || null;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b): b is Obj => isObj(b) && typeof b.text === 'string').map((b) => b.text as string).join('\n');
}

function shellCommand(command: unknown): string | null {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.every((c) => typeof c === 'string')) return null;
  const parts = command as string[];
  if (parts.length >= 3 && /(^|\/)(ba|z|da)?sh$/.test(parts[0]!) && ['-c', '-lc'].includes(parts[1]!)) return parts.at(-1)!;
  return parts.join(' ');
}

interface Events {
  texts: string[];
  edits: FileDiff[];
  calls: Array<{ id: string; command: string }>;
  results: Array<{ id: string; ok: boolean; output: string }>;
  runs: Array<{ command: string; ok: boolean; output: string }>;
}

function claudeEvents(rec: unknown): Events {
  const ev: Events = { texts: [], edits: [], calls: [], results: [], runs: [] };
  if (!isObj(rec) || rec.isSidechain === true || !isObj(rec.message)) return ev;
  const content = rec.message.content;
  if (!Array.isArray(content)) return ev;
  if (rec.type === 'assistant') {
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) ev.texts.push(b.text);
      if (b.type === 'tool_use' && b.name === 'Bash' && typeof b.id === 'string' && isObj(b.input) && typeof b.input.command === 'string') {
        ev.calls.push({ id: b.id, command: b.input.command });
      }
    }
  } else if (rec.type === 'user') {
    const results = content.filter((b): b is Obj => isObj(b) && b.type === 'tool_result');
    for (const b of results) {
      if (typeof b.tool_use_id === 'string') ev.results.push({ id: b.tool_use_id, ok: b.is_error !== true, output: resultText(b.content) });
    }
    const diff = results.length === 1 && results[0]!.is_error !== true ? claudeFileDiff(rec.toolUseResult) : null;
    if (diff) ev.edits.push(diff);
  }
  return ev;
}

function codexEvents(rec: unknown): Events {
  const ev: Events = { texts: [], edits: [], calls: [], results: [], runs: [] };
  if (!isObj(rec) || !isObj(rec.payload)) return ev;
  const p = rec.payload;
  if (rec.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
    ev.texts.push(...FORMATS.codex.parse([rec]).flatMap((i) => (i.kind === 'assistant' ? [i.markdown] : [])));
  } else if (rec.type === 'event_msg' && p.type === 'item_completed' && isObj(p.item)) {
    ev.edits.push(...codexFileChanges(p.item));
    const command = p.item.type === 'CommandExecution' ? shellCommand(p.item.command) : null;
    if (command !== null) {
      ev.runs.push({ command, ok: p.item.exit_code === 0, output: typeof p.item.aggregated_output === 'string' ? p.item.aggregated_output : '' });
    }
  }
  return ev;
}

const AGY_EXIT = /\bCommand exited with code (\d+)/;

/** Antigravity 的调用和结果分两条记录，改动要等结果出来才算数。 */
function agyReader(): (rec: unknown) => Events {
  const calls = new Map<string, { name: string; args: Obj }>();
  return (rec) => {
    const ev: Events = { texts: [], edits: [], calls: [], results: [], runs: [] };
    const step = agyToolEvents(rec);
    if (step.text.trim()) ev.texts.push(step.text);
    for (const c of step.calls) if (isObj(c.args)) calls.set(c.id, { name: c.name, args: c.args });
    const call = step.result && calls.get(step.result.id);
    if (!call || !step.result || step.result.status !== 'DONE') return ev;
    const output = step.result.content;
    const diff = agyFileDiff(call.name, call.args, output);
    if (diff) ev.edits.push(diff);
    const exit = AGY_EXIT.exec(output);
    if (exit && typeof call.args.CommandLine === 'string') ev.runs.push({ command: call.args.CommandLine, ok: exit[1] === '0', output });
    return ev;
  };
}

/** 对话用的 transcript.jsonl 会截断长参数。同一目录里还有一份完整的，改动从那里读。 */
export function agyFullTranscript<T extends { path: string }>(source: T): T {
  return { ...source, path: join(dirname(source.path), 'transcript_full.jsonl') };
}

export async function readChanges(source: TranscriptFile, format: keyof typeof FORMATS, scope: ChangeScope): Promise<TurnChanges> {
  const fmt = FORMATS[format];
  const { file, size } = await openTranscript(source);
  let records: unknown[];
  let complete: boolean;
  try {
    let checked = 0;
    const scan = await scanBackward(file, size, (s) => {
      const fresh = s.records.length - checked;
      checked = s.records.length;
      return s.records.slice(0, fresh).some((r) => fmt.startsTurn(r.value));
    }, SCAN_BYTES);
    const start = scan.records.findLastIndex((r) => fmt.startsTurn(r.value));
    complete = start >= 0 || scan.atStart;
    records = scan.records.slice(Math.max(0, start)).map((r) => r.value);
  } finally {
    await file.close();
  }

  const groups: ChangeGroup[] = [];
  const pending = new Map<string, string>();
  const checks = new Map<CheckRun['kind'], CheckRun>();
  let why: string | null | undefined;
  const record = (command: string, ok: boolean, output: string) => {
    for (const kind of checkKinds(command)) checks.set(kind, check(kind, command, ok, output));
  };
  const eventsOf = { claude: claudeEvents, codex: codexEvents, agy: agyReader() }[format];
  for (const rec of records) {
    const ev = eventsOf(rec);
    for (const text of ev.texts) why = firstSentence(text);
    for (const c of ev.calls) pending.set(c.id, c.command);
    for (const r of ev.results) {
      const command = pending.get(r.id);
      if (command !== undefined) record(command, r.ok, r.output);
    }
    for (const run of ev.runs) record(run.command, run.ok, run.output);
    for (const diff of ev.edits) {
      // 新的一件事从 agent 写了说明之后的第一处编辑开始
      if (!groups.length || why !== undefined) {
        groups.push({ why: why ?? null, edits: [] });
        why = undefined;
      }
      groups.at(-1)!.edits.push({ ...diff, risks: risksOf(diff, scope) });
    }
  }

  const all = groups.flatMap((g) => g.edits);
  const clipped = clipDiffs(all, TURN_DIFF_CHARS);
  let i = 0;
  for (const g of groups) g.edits = g.edits.map((e) => ({ ...clipped[i++]!, risks: e.risks }));
  return {
    mode: 'changes',
    complete,
    groups,
    checks: (['test', 'build'] as const).flatMap((k) => checks.get(k) ?? []),
    files: new Set(all.map((e) => e.to ?? e.path)).size,
    added: all.reduce((n, e) => n + e.added, 0),
    removed: all.reduce((n, e) => n + e.removed, 0),
    cut: clipped.some((e) => e.cut === true),
  };
}
