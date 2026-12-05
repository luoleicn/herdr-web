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

function run(dir: string): number {
  return spawnSync('bash', [script], { cwd: dir, encoding: 'utf8' }).status ?? -1;
}

describe('check-leaks.sh', () => {
  it('fails when a staged file matches a private pattern', () => {
    const dir = repo('secret-host\\.test\n');
    stage(dir, 'a.txt', 'connect to secret-host.test now\n');
    expect(run(dir)).toBe(1);
  });

  it('passes when nothing matches', () => {
    const dir = repo('secret-host\\.test\n');
    stage(dir, 'a.txt', 'connect to example.com\n');
    expect(run(dir)).toBe(0);
  });

  it('always rejects private key material', () => {
    const dir = repo(null);
    stage(dir, 'k.txt', ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ') + '\nabc\n');
    expect(run(dir)).toBe(1);
  });

  it('passes with a warning when the patterns file is absent', () => {
    const dir = repo(null);
    stage(dir, 'a.txt', 'hello\n');
    expect(run(dir)).toBe(0);
  });
});
