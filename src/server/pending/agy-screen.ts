// Antigravity CLI (AGY) 可见屏幕底部的待处理输入预览（▸ ...）解析器。
// 锚定被上下两条横线夹住的 > 输入框，自下而上仅扫描上边框正上方到旋转进度行之间的排队区。
import { readDialog } from '../dialog.js';
import { stripPendingAttachments } from './claude-log.js';
import type { ObservedInput, QueueObservation } from './tracker.js';

const MAX_SCAN_LINES = 80;
const MAX_BELOW_BOTTOM_RULE = 6;
const MAX_COMPOSER_HEIGHT = 14;
const MAX_ABOVE_COMPOSER = 40;
const MAX_BLANK_GAP = 2;

const ANSI_RE = /\x1b\[[0-9;:?]*[@-~]/g;
const RULE_RE = /^\s*[─━═]{10,}\s*$/;
const COMPOSER_PROMPT_RE = /^\s*>\s?/;
const SPINNER_RE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⢿⣻⣽⣾⣷⣯⣟⡿]\s+/;
const STEP_BULLET_RE = /^\s*[○●◉]\s+/;
const ENTRY_RE = /^(\s*)▸\s+(.*)$/;
const NON_QUEUE_ENTRY_RE = /^Thought for \d+(?:\.\d+)?[smh]\b/i;
const INLINE_HINT_RE = /\s*\([^()]*\b(?:to send immediately|to edit queued messages?)\)\s*$/i;
const HINT_LINE_RE = /^\s*(?:press\s+.*to\s+edit\s+queued\s+messages?|\([^()]*\bto\s+send\s+immediately\))\s*$/i;
const ELLIPSIS_ONLY_RE = /^(?:…|\.\.\.)$/;

function stripAnsi(line: string): string {
  return line.replace(ANSI_RE, '').replace(/\r$/, '');
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n += line[n] === '\t' ? 2 : 1;
  return n;
}

/** 定位 AGY 被上下两条横线夹住的 > 输入框，返回上边框行号；找不到时返回 -1。 */
function findComposerTopRule(lines: string[]): number {
  let bottomRule = -1;
  let nonEmptyBelow = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (RULE_RE.test(lines[i]!)) {
      bottomRule = i;
      break;
    }
    nonEmptyBelow++;
    if (nonEmptyBelow > MAX_BELOW_BOTTOM_RULE) return -1;
  }
  if (bottomRule < 2) return -1;

  let sawPrompt = false;
  const minTop = Math.max(0, bottomRule - MAX_COMPOSER_HEIGHT);
  for (let i = bottomRule - 1; i >= minTop; i--) {
    const line = lines[i]!;
    if (RULE_RE.test(line)) {
      return sawPrompt ? i : -1;
    }
    if (COMPOSER_PROMPT_RE.test(line)) sawPrompt = true;
  }
  return -1;
}

export function parseAgyPendingInputs(
  visible: string,
  opts?: { truncated?: boolean; uploadRoot?: string },
): QueueObservation {
  const truncatedRead = opts?.truncated === true;
  const rawLines = visible.split('\n').slice(-MAX_SCAN_LINES).map(stripAnsi);
  const tailText = rawLines.join('\n');

  if (!tailText.trim() || readDialog(tailText)) {
    return { state: 'unknown' };
  }

  const topRuleIdx = findComposerTopRule(rawLines);
  if (topRuleIdx < 0) {
    return { state: 'unknown' };
  }

  // 第一阶段：从输入框上边框正上方自下而上界定排队区，遇到旋转进度行、步骤圆点或正文即停
  const scanEnd = topRuleIdx - 1;
  const floor = Math.max(0, scanEnd - MAX_ABOVE_COMPOSER + 1);
  let regionStart = scanEnd + 1;
  let blankRun = 0;
  let sawEntry = false;
  let stoppedAtSpinner = false;
  let sawQueueHint = false;

  for (let i = scanEnd; i >= floor; i--) {
    const line = rawLines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      blankRun++;
      if (blankRun > MAX_BLANK_GAP) break;
      regionStart = i;
      continue;
    }

    if (SPINNER_RE.test(line)) {
      stoppedAtSpinner = true;
      break;
    }
    if (STEP_BULLET_RE.test(line) || RULE_RE.test(line)) break;

    const entry = ENTRY_RE.exec(line);
    if (entry && !NON_QUEUE_ENTRY_RE.test(entry[2]!.trim())) {
      blankRun = 0;
      sawEntry = true;
      if (INLINE_HINT_RE.test(entry[2]!)) sawQueueHint = true;
      regionStart = i;
      continue;
    }

    if (HINT_LINE_RE.test(line)) {
      blankRun = 0;
      sawQueueHint = true;
      regionStart = i;
      continue;
    }

    if (leadingSpaces(line) >= 2) {
      blankRun = 0;
      regionStart = i;
      continue;
    }

    break;
  }

  // 排队区必须紧接在旋转进度行下方，或带有 AGY 的队列操作提示，避免误认回合结束时的折叠思考行（▸ Thought for ...）
  if (!sawEntry || (!stoppedAtSpinner && !sawQueueHint)) {
    return truncatedRead ? { state: 'unknown' } : { state: 'known', items: [] };
  }

  // 第二阶段：在排队区内自上而下解析每个 ▸ 条目及其折行续行
  const region = rawLines.slice(regionStart, scanEnd + 1);
  let current: { indent: number; lines: string[]; truncated: boolean } | null = null;
  const rawEntries: Array<{ text: string; truncated: boolean }> = [];

  const flush = () => {
    if (!current) return;
    const joined = current.lines.join(' ').replace(/\s+/g, ' ').replace(INLINE_HINT_RE, '').trim();
    if (joined) rawEntries.push({ text: joined, truncated: current.truncated });
    current = null;
  };

  for (const line of region) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (HINT_LINE_RE.test(line)) {
      flush();
      continue;
    }
    const entry = ENTRY_RE.exec(line);
    if (entry && !NON_QUEUE_ENTRY_RE.test(entry[2]!.trim())) {
      flush();
      current = {
        indent: leadingSpaces(entry[1]!),
        lines: [entry[2]!.trim()],
        truncated: false,
      };
      continue;
    }
    if (current && leadingSpaces(line) > current.indent) {
      if (ELLIPSIS_ONLY_RE.test(trimmed)) current.truncated = true;
      else current.lines.push(trimmed);
      continue;
    }
    flush();
  }
  flush();

  const items: ObservedInput[] = [];
  for (const entry of rawEntries) {
    const endsEllipsis = entry.truncated || /(?:…|\.\.\.)$/.test(entry.text);
    const cleaned = stripPendingAttachments(entry.text, opts?.uploadRoot);
    const strippedText = cleaned.text.replace(/(?:…|\.\.\.)+$/, '').trim();
    const truncated = endsEllipsis || cleaned.strippedTruncated;
    if (!strippedText && !cleaned.attachments?.length && !cleaned.strippedTruncated) continue;
    items.push({
      text: truncated && strippedText ? `${strippedText}…` : strippedText,
      ...(truncated ? { truncated: true as const } : {}),
      mode: 'unknown',
      ...(cleaned.attachments ? { attachments: cleaned.attachments } : {}),
    });
  }

  if (items.length === 0) {
    return truncatedRead ? { state: 'unknown' } : { state: 'known', items: [] };
  }
  return { state: truncatedRead ? 'partial' : 'known', items };
}
