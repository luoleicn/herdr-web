// Codex TUI 可见屏幕底部的待处理输入预览（steer / queued follow-up）解析器。
// 锚定底部输入框（›）自下而上界定预览区，绝不扫描上方滚动历史或工具输出。
import { codexModelMenu } from '../../shared/slash-command.js';
import { parseActivity } from '../activity.js';
import { readDialog } from '../dialog.js';
import { stripPendingAttachments } from './claude-log.js';
import type { ObservedInput, QueueObservation } from './tracker.js';

const MAX_SCAN_LINES = 80;
const MAX_BELOW_COMPOSER = 12;
const MAX_ABOVE_COMPOSER = 40;
const MAX_BLANK_GAP = 3;

const ANSI_RE = /\x1b\[[0-9;:?]*[@-~]/g;
const COMPOSER_RE = /^\s*(?:[│┃|]\s*)?[›»](?:\s|$)/;
const MENU_OPTION_RE = /^\s*(?:[│┃|]\s*)?[›»]\s*[1-9]\.\s/;
const BORDER_RE = /^[\s─━═╭╮╰╯┌┐└┘┬┴┼│┃|]+$/;
const STEER_HEADER_RE = /^\s*(?:[•●·*-]\s*)?Messages to be submitted after next tool call\b/i;
const QUEUE_HEADER_RE = /^\s*(?:[•●·*-]\s*)?(?:Messages to be submitted at end of turn|Queued(?:\s+follow-up)?\s+(?:inputs|messages))\b/i;
const ENTRY_ARROW_RE = /^(\s*)↳\s?(.*)$/;
const NON_QUEUE_ARROW_RE = /^(?:Hook\b|\(interrupted\)|show all\b)/i;
const ELLIPSIS_ONLY_RE = /^(?:…|\.\.\.)$/;
const HINT_RE = /^\s*(?:(?:press\s+)?(?:alt\+(?:↑|up|\^)|↑|tab|esc)\b.*\b(?:edit|queue|queued|previous|steer|interrupt)\b|.*\bedit\s+(?:last\s+)?queued\s+(?:message|input)\b|.*\bto\s+edit\s+previous\s+message\b|.*\btab\s+to\s+queue\b)/i;
const FOOTER_RE = /(?:\b\d+%\s+left\b|\bfor\s+shortcuts\b|\bshift\+tab\b|\bcontext\s+left\b|\bauto-compact\b|·\s*~\/|·\s*\/)/i;
const CONVERSATION_BULLET_RE = /^\s*[•●]\s+\S/;
const STATUS_LINE_RE = /^\s*[^\p{L}\p{N}\s]\s+.+\([^()]*\)\s*$/u;

function stripAnsi(line: string): string {
  return line.replace(ANSI_RE, '').replace(/\r$/, '');
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n += line[n] === '\t' ? 2 : 1;
  return n;
}

function isWorkingStatusLine(line: string): boolean {
  if (!STATUS_LINE_RE.test(line)) return false;
  const act = parseActivity(line);
  return act.elapsedSec !== null || act.tokens !== null || /\besc to interrupt\b/i.test(line);
}

function isOverlayScreen(tail: string, lines: string[]): boolean {
  if (codexModelMenu(tail)) return true;
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  const footer = nonEmpty.at(-1);
  if (footer === 'enter details · esc close' && nonEmpty.includes('Lifecycle hooks from config and enabled plugins.')) return true;
  if (footer === 'esc back' && nonEmpty.includes('Turn hooks on or off. Your changes are saved automatically.')) return true;
  if (readDialog(tail)) return true;
  return false;
}

function findComposerAnchor(lines: string[]): number {
  let nonEmptySeen = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (COMPOSER_RE.test(line) && !MENU_OPTION_RE.test(line)) {
      return i;
    }
    nonEmptySeen++;
    if (nonEmptySeen > MAX_BELOW_COMPOSER) break;
    // 顶部下方只允许边框、底部状态栏或草稿续行；若遇到明显的主对话气泡则停止
    if (CONVERSATION_BULLET_RE.test(line) && !FOOTER_RE.test(line) && !HINT_RE.test(line)) break;
  }
  return -1;
}

export function parseCodexPendingInputs(
  visible: string,
  opts?: { truncated?: boolean; uploadRoot?: string },
): QueueObservation {
  const truncatedRead = opts?.truncated === true;
  const rawLines = visible.split('\n').slice(-MAX_SCAN_LINES).map(stripAnsi);
  const tailText = rawLines.join('\n');

  if (!tailText.trim() || isOverlayScreen(tailText, rawLines)) {
    return { state: 'unknown' };
  }

  const composerIdx = findComposerAnchor(rawLines);
  if (composerIdx < 0) {
    return { state: 'unknown' };
  }

  // 跳过输入框上边框
  let scanEnd = composerIdx - 1;
  while (scanEnd >= 0 && BORDER_RE.test(rawLines[scanEnd]!) && rawLines[scanEnd]!.trim() !== '') {
    scanEnd--;
  }

  // 第一阶段：从输入框正上方自下而上界定待处理预览区，遇到状态行或正文即停
  const floor = Math.max(0, scanEnd - MAX_ABOVE_COMPOSER + 1);
  let regionStart = scanEnd + 1;
  let blankRun = 0;
  let sawHeader = false;
  let sawArrow = false;
  let sawHint = false;

  for (let i = scanEnd; i >= floor; i--) {
    const line = rawLines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      blankRun++;
      if (blankRun > MAX_BLANK_GAP) break;
      regionStart = i;
      continue;
    }

    if (isWorkingStatusLine(line)) break;

    if (STEER_HEADER_RE.test(line) || QUEUE_HEADER_RE.test(line)) {
      blankRun = 0;
      sawHeader = true;
      regionStart = i;
      continue;
    }

    const arrow = ENTRY_ARROW_RE.exec(line);
    if (arrow && !NON_QUEUE_ARROW_RE.test(arrow[2]!.trim())) {
      blankRun = 0;
      sawArrow = true;
      regionStart = i;
      continue;
    }

    if (HINT_RE.test(line)) {
      blankRun = 0;
      sawHint = true;
      regionStart = i;
      continue;
    }

    // 非队列标题的对话圆点或顶格正文视为预览区上边界
    if (CONVERSATION_BULLET_RE.test(line)) break;
    const indent = leadingSpaces(line);
    if (indent >= 2 && !BORDER_RE.test(line)) {
      // 可能是多行排队项的折行续行或独立省略号行（    …）；暂纳入候选区，由第二阶段严格归属到上方 ↳ 项
      blankRun = 0;
      regionStart = i;
      continue;
    }
    break;
  }

  // 无标题时仅在同时看到 ↳ 条目与队列编辑提示时才认定为旧版排队区，避免误认普通输出里的 ↳
  if (!sawArrow || (!sawHeader && !sawHint)) {
    return truncatedRead ? { state: 'unknown' } : { state: 'known', items: [] };
  }

  // 第二阶段：在预览区内自上而下解析分组和每个 ↳ 条目及其折行续行
  const region = rawLines.slice(regionStart, scanEnd + 1);
  let currentMode: 'steer' | 'queue' = 'queue';
  let current: { mode: 'steer' | 'queue'; indent: number; lines: string[]; truncated: boolean } | null = null;
  const rawEntries: Array<{ mode: 'steer' | 'queue'; text: string; truncated: boolean }> = [];

  const flush = () => {
    if (!current) return;
    const joined = current.lines.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) rawEntries.push({ mode: current.mode, text: joined, truncated: current.truncated });
    current = null;
  };

  for (const line of region) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (STEER_HEADER_RE.test(line)) {
      flush();
      currentMode = 'steer';
      continue;
    }
    if (QUEUE_HEADER_RE.test(line)) {
      flush();
      currentMode = 'queue';
      continue;
    }
    if (HINT_RE.test(line)) {
      flush();
      continue;
    }
    const arrow = ENTRY_ARROW_RE.exec(line);
    if (arrow && !NON_QUEUE_ARROW_RE.test(arrow[2]!.trim())) {
      flush();
      current = {
        mode: currentMode,
        indent: leadingSpaces(arrow[1]!),
        lines: [arrow[2]!.trim()],
        truncated: false,
      };
      continue;
    }
    // 只有缩进严格大于 ↳ 行首的续行（含 Codex 超过 3 行时的独立「    …」行）才并入当前条目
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
      mode: entry.mode,
      ...(cleaned.attachments ? { attachments: cleaned.attachments } : {}),
    });
  }

  if (items.length === 0) {
    return truncatedRead ? { state: 'unknown' } : { state: 'known', items: [] };
  }
  return { state: truncatedRead ? 'partial' : 'known', items };
}
