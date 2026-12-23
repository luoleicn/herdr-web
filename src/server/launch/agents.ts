import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import { basename } from 'node:path';
import { LAUNCH_KINDS, type LaunchKind } from '../../shared/types.js';

/**
 * Codex 在终端标题里显示线程 ID（0.174 起；更早的版本只会提示一条配置警告），
 * 网关据此确认窗格里正在进行的对话。
 */
export const CODEX_TITLE_ARGS = ['-c', 'tui.terminal_title=["thread-name","project-name","thread-id"]'];

/** 手机上能新建的 agent：herdr 的类型 → 官方可执行文件、显示名、启动时固定加的参数、恢复会话的参数。 */
export const LAUNCHABLE: Record<LaunchKind, {
  executable: string;
  label: string;
  startArgs: string[];
  resumeArgs: ((id: string) => string[]) | null;
}> = {
  claude: { executable: 'claude', label: 'Claude', startArgs: [], resumeArgs: (id) => ['--resume', id] },
  codex: { executable: 'codex', label: 'Codex', startArgs: CODEX_TITLE_ARGS, resumeArgs: (id) => ['resume', id] },
  agy: { executable: 'agy', label: 'Antigravity', startArgs: [], resumeArgs: null },
};

const DETECT_TTL_MS = 600_000;
const DETECT_RETRY_MS = 60_000;
const DETECT_TIMEOUT_MS = 10_000;
const MAX_DETECT_BYTES = 64 * 1024;
const EXECUTABLES = LAUNCH_KINDS.map((k) => LAUNCHABLE[k].executable);
const DETECT_SCRIPT = `for c in ${EXECUTABLES.join(' ')}; do command -v "$c" >/dev/null 2>&1 && echo "$c found"; done`;

function shellInvocation(shell: string, script: string): { args: string[] } {
  const name = basename(shell);
  if (name === 'fish') {
    const fishScript = `for c in ${EXECUTABLES.join(' ')}; type -q $c; and echo "$c found"; end`;
    return { args: ['-lic', fishScript] };
  }
  if (name === 'tcsh' || name === 'csh') {
    const cshScript = `foreach c (${EXECUTABLES.join(' ')})\nwhich $c >/dev/null && echo "$c found"\nend`;
    return { args: ['-ic', cshScript] };
  }
  if (name === 'nu') {
    const nuScript = `for c in [${EXECUTABLES.join(' ')}] { if (which $c | is-not-empty) { print $"($c) found" } }`;
    return { args: ['-lic', nuScript] };
  }
  return { args: ['-lic', script] };
}

export function defaultUserShell(): string {
  if (process.env.SHELL) return process.env.SHELL;
  try {
    return userInfo().shell || '/bin/sh';
  } catch {
    return '/bin/sh';
  }
}

export type ShellRunner = (shell: string, script: string, env: Record<string, string>, timeoutMs: number) => Promise<string>;

/** 用用户的登录交互 shell 检测：网关作为系统服务运行，PATH 和用户终端里不同。超时用 SIGKILL 杀整组，避免交互 shell 忽略 SIGTERM 挂死。 */
export const defaultShellRunner: ShellRunner = (shell, script, env, timeoutMs) => new Promise((resolve, reject) => {
  const { args } = shellInvocation(shell, script);
  const child = spawn(shell, args, { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let settled = false;
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  };
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    fn();
  };
  const timer = setTimeout(() => {
    killGroup();
    child.stdout?.destroy();
    finish(() => reject(new Error('agent detection timed out')));
  }, timeoutMs);
  child.stdout?.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_DETECT_BYTES) {
      killGroup();
      child.stdout?.destroy();
      finish(() => reject(new Error('agent detection output exceeded limit')));
      return;
    }
    chunks.push(chunk);
  });
  child.on('error', (err) => finish(() => reject(err)));
  child.on('close', (code) => {
    if (code === 0) finish(() => resolve(Buffer.concat(chunks).toString('utf8')));
    else finish(() => reject(new Error(`shell exited with code ${code ?? 'null'}`)));
  });
});

/** 只认 `<可执行文件> found` 这种整行，按 LAUNCHABLE 的顺序返回，忽略 shell 启动时打印的其他内容。 */
export function parseDetected(output: string): LaunchKind[] {
  const found = new Set(output.split('\n').map((l) => /^([a-z]+) found$/.exec(l)?.[1]));
  return LAUNCH_KINDS.filter((k) => found.has(LAUNCHABLE[k].executable));
}

export class AgentDetector {
  private cached: { kinds: LaunchKind[]; until: number } | null = null;
  private probing: Promise<LaunchKind[]> | null = null;
  private readonly run: ShellRunner;
  private readonly now: () => number;
  private readonly shell: string;
  private readonly env: Record<string, string>;

  constructor(private readonly opts: {
    override: LaunchKind[] | null;
    run?: ShellRunner;
    shell?: string;
    env?: { HOME: string; USER: string };
    now?: () => number;
  }) {
    this.run = opts.run ?? defaultShellRunner;
    this.now = opts.now ?? Date.now;
    this.shell = opts.shell ?? defaultUserShell();
    const env = opts.env ?? { HOME: process.env.HOME ?? '', USER: process.env.USER ?? '' };
    this.env = { HOME: env.HOME, USER: env.USER, SHELL: this.shell, TERM: 'dumb' };
  }

  available(): Promise<LaunchKind[]> {
    if (this.opts.override) return Promise.resolve([...this.opts.override]);
    if (this.cached && this.now() < this.cached.until) return Promise.resolve(this.cached.kinds);
    this.probing ??= this.run(this.shell, DETECT_SCRIPT, this.env, DETECT_TIMEOUT_MS).then(
      (out) => {
        const kinds = parseDetected(out);
        this.cached = { kinds, until: this.now() + DETECT_TTL_MS };
        return kinds;
      },
      () => {
        // 检测失败时先当作都没装，一分钟后再试，不会每次请求都启动 shell
        this.cached = { kinds: [], until: this.now() + DETECT_RETRY_MS };
        return [];
      },
    ).finally(() => { this.probing = null; });
    return this.probing;
  }

  /** 网关启动后在后台检测一次，第一次打开新建页时不用等。 */
  warm(): void {
    void this.available();
  }
}
