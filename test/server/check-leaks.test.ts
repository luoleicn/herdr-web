import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const script = resolve(import.meta.dirname, '../../scripts/check-leaks.sh');
const sessionId = ['session', '01ExampleSession01234567'].join('_');

function repo(patterns: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'hw-leaks-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (patterns !== null) {
    mkdirSync(join(dir, 'private'));
    writeFileSync(join(dir, 'private/leak-patterns.txt'), patterns);
  }
  return dir;
}

function stage(dir: string, name: string, content: string): void {
  writeFileSync(join(dir, name), content);
  execFileSync('git', ['add', name], { cwd: dir });
}

function run(dir: string, ...args: string[]) {
  return spawnSync('bash', [script, ...args], { cwd: dir, encoding: 'utf8' });
}

function commit(dir: string, message: string): string {
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', message], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function checkPush(dir: string, tip: string, base: string) {
  return spawnSync('bash', [script, '--push'], {
    cwd: dir,
    encoding: 'utf8',
    input: `HEAD ${tip} refs/heads/published ${base}\n`,
  });
}

describe('check-leaks.sh', () => {
  it('fails when a staged file matches a private pattern', () => {
    const dir = repo('secret-host\\.test\n');
    stage(dir, 'a.txt', 'connect to secret-host.test now\n');
    expect(run(dir).status).toBe(1);
  });

  it('passes when nothing matches', () => {
    const dir = repo('secret-host\\.test\n');
    stage(dir, 'a.txt', 'connect to example.com\n');
    expect(run(dir).status).toBe(0);
  });

  it('always rejects private key material', () => {
    const dir = repo(null);
    stage(dir, 'k.txt', ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ') + '\nabc\n');
    expect(run(dir).status).toBe(1);
  });

  it('passes with a warning when the patterns file is absent', () => {
    const dir = repo(null);
    stage(dir, 'a.txt', 'hello\n');
    expect(run(dir).status).toBe(0);
  });

  it('checks the staged version and suppresses the matched content', () => {
    const dir = repo('synthetic-marker\n');
    stage(dir, 'a.txt', 'synthetic-marker\n');
    writeFileSync(join(dir, 'a.txt'), 'clean working-tree copy\n');
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain('synthetic-marker');
  });

  it('checks the destination blob of a rename', () => {
    const dir = repo('synthetic-marker\n');
    stage(dir, 'old.txt', 'synthetic-marker\n');
    commit(dir, 'Fixture');
    execFileSync('git', ['mv', 'old.txt', 'new.txt'], { cwd: dir });
    expect(run(dir).status).toBe(1);
  });

  it('checks commit messages without echoing matches', () => {
    const dir = repo('synthetic-marker\n');
    writeFileSync(join(dir, 'message.txt'), 'Update synthetic-marker fixture\n');
    const result = run(dir, '--message', 'message.txt');
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain('synthetic-marker');
  });

  it('always rejects Claude session links, in messages and staged files', () => {
    const dir = repo(null);
    const link = `https://claude.ai/code/${sessionId}`;
    writeFileSync(join(dir, 'message.txt'), `feat: x\n\nClaude-Session: ${link}\n`);
    expect(run(dir, '--message', 'message.txt').status).toBe(1);
    writeFileSync(join(dir, 'ok.txt'), 'feat: x\n\nGenerated with Claude Code\n');
    expect(run(dir, '--message', 'ok.txt').status).toBe(0);
    stage(dir, 'notes.md', `see ${link}\n`);
    expect(run(dir).status).toBe(1);
  });

  it('rejects standalone Claude session IDs and shared links', () => {
    const dir = repo(null);
    stage(dir, 'notes.md', `Session ${sessionId}\n`);
    expect(run(dir).status).toBe(1);
    const sharedLink = ['https://claude.ai/share/', 'fixture-link'].join('');
    writeFileSync(join(dir, 'message.txt'), `See ${sharedLink}\n`);
    expect(run(dir, '--message', 'message.txt').status).toBe(1);
  });

  it('blocks a push whose earlier commit contains a session ID, even after removal', () => {
    const dir = repo(null);
    stage(dir, 'notes.md', 'Generated with Claude Code\n');
    const base = commit(dir, 'Initial notes');
    stage(dir, 'notes.md', `Session ${sessionId}\n`);
    commit(dir, 'Draft notes');
    stage(dir, 'notes.md', 'Generated with Claude Code\n');
    const tip = commit(dir, 'Clean notes');

    const result = checkPush(dir, tip, base);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain(sessionId);
  });

  it('checks commit messages in a new branch and allows generic attribution', () => {
    const dir = repo(null);
    stage(dir, 'notes.md', 'Generated with Claude Code\n');
    const base = commit(dir, 'Initial notes\n\nGenerated with Claude Code');
    const newBranch = '0'.repeat(base.length);
    expect(checkPush(dir, base, newBranch).status).toBe(0);

    stage(dir, 'notes.md', 'Updated notes\n');
    const tip = commit(dir, `Update notes\n\nClaude-Session: ${sessionId}`);
    expect(checkPush(dir, tip, newBranch).status).toBe(1);
  });

  it('applies the private patterns to new objects in a push, but not to history the remote already has', () => {
    const dir = repo('synthetic-host\.example\n');
    // 远端已有的旧历史里出现过敏感词（例如清理前的历史）：不应阻止推送新的提交
    stage(dir, 'notes.md', 'old synthetic-host.example\n');
    const published = commit(dir, 'Old notes');
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', published], { cwd: dir });
    stage(dir, 'notes.md', 'clean\n');
    const clean = commit(dir, 'Clean notes');
    const newBranch = '0'.repeat(clean.length);
    expect(checkPush(dir, clean, newBranch).status).toBe(0);

    stage(dir, 'notes.md', 'new synthetic-host.example\n');
    const leaking = commit(dir, 'Leak');
    const result = checkPush(dir, leaking, newBranch);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain('synthetic-host');
  });
});
