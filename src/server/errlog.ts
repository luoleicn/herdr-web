// 意外出错时在 journald 里留一行，方便事后排查：只记在哪里出错、错误类型、错误码和出错的代码位置，
// 不记错误消息（里面可能有路径、文件名或对话内容）。同一种错误一分钟只写一行，其余计数。

const WINDOW_MS = 60_000;
const MAX_KINDS = 64;
const CODE = /^[A-Za-z0-9_]{1,40}$/;
// 本项目代码里的位置：…/dist/server/x.js:12:3 或 …/src/server/x.ts:12:3，只留 dist/ 或 src/ 之后的部分
const FRAME = /\/((?:dist|src)\/[^\s():]+):(\d+):\d+\)?\s*$/;

export interface ErrorLog {
  report(where: string, err: unknown): void;
}

function site(err: unknown): string | null {
  const stack = (err as { stack?: unknown } | null)?.stack;
  if (typeof stack !== 'string') return null;
  for (const line of stack.split('\n').slice(1)) {
    if (line.includes('node_modules')) continue;
    const m = FRAME.exec(line);
    if (m) return `${m[1]}:${m[2]}`;
  }
  return null;
}

export function createErrorLog(opts: { write?: (line: string) => void; now?: () => number } = {}): ErrorLog {
  const write = opts.write ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const now = opts.now ?? Date.now;
  const recent = new Map<string, { at: number; more: number }>();

  return {
    report(where, err) {
      const e = err as { name?: unknown; code?: unknown } | null;
      const name = err instanceof Error && typeof e?.name === 'string' ? e.name : typeof err;
      const code = typeof e?.code === 'string' && CODE.test(e.code) ? e.code : null;
      const key = `${where}|${name}|${code}`;
      const t = now();
      const last = recent.get(key);
      if (last && t >= last.at && t - last.at < WINDOW_MS) {
        last.more++;
        return;
      }
      recent.delete(key);
      if (recent.size >= MAX_KINDS) recent.delete(recent.keys().next().value!);
      recent.set(key, { at: t, more: 0 });
      const at = site(err);
      const more = last?.more ? ` (${last.more} more in the last minute)` : '';
      write(`herdr-web: ${where} failed: ${name}${code ? ` ${code}` : ''}${at ? ` at ${at}` : ''}${more}`);
    },
  };
}

/** 网关进程共用的一份：写到 stderr，由 systemd 收进 journald。 */
export const errorLog = createErrorLog();
