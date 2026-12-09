// 这台手机上每个 agent 输入框里没发出去的文字。存在本机浏览器里，不经过网关。
// 每个 agent 单独一项：打字时只写这一项，不必每次读写全部草稿。

const PREFIX = 'herdr-web:draft:';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DRAFTS = 20;
const MAX_CHARS = 50_000;

interface Stored {
  text: string;
  at: number;
}

function parse(raw: string | null): Stored | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<Stored>;
    return typeof v.text === 'string' && typeof v.at === 'number' ? { text: v.text, at: v.at } : null;
  } catch {
    return null;
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // 存储不可用时没什么可删的
  }
}

function draftKeys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
  } catch {
    return [];
  }
}

/** 删掉过期和损坏的草稿；为新草稿腾位置时再删最旧的，最多留 keep 条。 */
function prune(now: number, keep: number): void {
  const live: Array<{ key: string; at: number }> = [];
  for (const key of draftKeys()) {
    const d = parse(localStorage.getItem(key));
    if (!d || now - d.at > MAX_AGE_MS) remove(key);
    else live.push({ key, at: d.at });
  }
  live.sort((a, b) => a.at - b.at);
  for (const old of live.slice(0, Math.max(0, live.length - keep))) remove(old.key);
}

export function loadDraft(agent: string, now = Date.now()): string {
  prune(now, MAX_DRAFTS);
  try {
    return parse(localStorage.getItem(PREFIX + agent))?.text ?? '';
  } catch {
    return '';
  }
}

/** 输入框清空、或长得不适合存时删掉这一项，免得留下一份旧的。 */
export function saveDraft(agent: string, text: string, now = Date.now()): void {
  const key = PREFIX + agent;
  if (!text || text.length > MAX_CHARS) return remove(key);
  try {
    if (localStorage.getItem(key) === null) prune(now, MAX_DRAFTS - 1);
    localStorage.setItem(key, JSON.stringify({ text, at: now }));
  } catch {
    // 隐私模式或空间满了就只留在当前页面里
  }
}

/** 退出登录时调用：这台手机上不再留任何没发出的文字。 */
export function clearAllDrafts(): void {
  for (const key of draftKeys()) remove(key);
}
