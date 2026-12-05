import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const script = resolve(import.meta.dirname, '../../scripts/check-leaks.sh');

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
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'Fixture'], { cwd: dir });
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
    const link = ['https://claude.ai/code/', 'session_', '01AbCdEfGhIjKlMnOpQrStUv'].join('');
    writeFileSync(join(dir, 'message.txt'), `feat: x\n\nClaude-Session: ${link}\n`);
    expect(run(dir, '--message', 'message.txt').status).toBe(1);
    writeFileSync(join(dir, 'ok.txt'), 'feat: x\n\nGenerated with Claude Code\n');
    expect(run(dir, '--message', 'ok.txt').status).toBe(0);
    stage(dir, 'notes.md', `see ${link}\n`);
    expect(run(dir).status).toBe(1);
  });
});
