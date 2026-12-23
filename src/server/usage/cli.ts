import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { defaultUserShell } from '../launch/agents.js';
import type { QuotaGroup } from '../../shared/types.js';
import { agyGroups, codexGroups, record } from './parse.js';

const COMMANDS = {
  agy: 'exec agy usage --json',
  codex: 'exec codex app-server --listen stdio://',
};

// 与 agent 检测一样使用工作站登录 shell。命令固定，不传入请求、窗格目录或会话内容。
export function queryCli(kind: keyof typeof COMMANDS, shell = defaultUserShell(), timeoutMs = 8500): Promise<QuotaGroup[]> {
  return new Promise((resolve) => {
    const child = spawn(shell, ['-lic', COMMANDS[kind]], {
      cwd: homedir(), detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, SHELL: shell, TERM: 'dumb' },
    });
    let bytes = 0;
    let pending = '';
    let initialized = false;
    let answer: QuotaGroup[] | null = null;
    let done = false;
    let timer = setTimeout(() => finish(answer ?? []), timeoutMs);
    function finish(groups: QuotaGroup[]) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      resolve(groups);
    }

    const send = (rpc: object) => child.stdin.write(JSON.stringify(rpc) + '\n');
    child.on('error', () => finish([]));
    child.stdin.on('error', () => finish(answer ?? []));
    child.stdout.on('error', () => finish([]));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (done || answer) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 256 * 1024) return finish([]);
      pending += chunk;
      if (kind !== 'codex') return;
      let end: number;
      while (!done && (end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (!line.startsWith('{')) continue;
        let msg;
        try { msg = record(JSON.parse(line)); } catch { continue; }
        if (msg.id === 1 && !initialized) {
          if (!msg.result || msg.error) return finish([]);
          initialized = true;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2 && initialized) {
          answer = msg.error ? [] : codexGroups(msg.result);
          // 先关闭标准输入，让 app-server 正常退出。超时再清理整个进程组。
          child.stdin.end();
          clearTimeout(timer);
          timer = setTimeout(() => finish(answer ?? []), 400);
          return;
        }
      }
    });
    child.on('close', (code) => {
      if (done) return;
      if (answer) return finish(answer);
      if (code === 0 && kind === 'agy') {
        try { return finish(agyGroups(JSON.parse(pending.slice(pending.indexOf('{'))))); } catch { /* 无可用额度 */ }
      }
      finish([]);
    });
    if (kind === 'codex') {
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'herdr_web', title: 'herdr-web', version: '0.1.0' } } });
    } else child.stdin.end();
  });
}
