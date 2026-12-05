import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli, type CliIO } from '../../src/server/cli.js';

function memIO(): CliIO & { out: string; err: string } {
  const io = {
    out: '',
    err: '',
    stdout(s: string) {
      io.out += s;
    },
    stderr(s: string) {
      io.err += s;
    },
    env: process.env,
  };
  return io;
}

let savedHome: string | undefined;
let home: string;
beforeEach(() => {
  savedHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'hw-home-'));
  process.env.HOME = home;
  delete process.env.HERDR_WEB_CONFIG;
});
afterEach(() => {
  process.env.HOME = savedHome;
});

describe('cli', () => {
  it('unknown command exits 2', async () => {
    const io = memIO();
    expect(await runCli(['frobnicate'], io)).toBe(2);
    expect(io.err).toContain('用法');
  });

  it('init creates config and key once', async () => {
    const io = memIO();
    expect(await runCli(['init'], io)).toBe(0);
    const dir = join(home, '.config/herdr-web');
    const example = readFileSync(resolve(import.meta.dirname, '../../config.example.toml'), 'utf8');
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(example);
    expect(existsSync(join(dir, 'tunnel_ed25519.pub'))).toBe(true);
    expect(statSync(join(dir, 'tunnel_ed25519')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const key = readFileSync(join(dir, 'tunnel_ed25519'), 'utf8');

    const io2 = memIO();
    expect(await runCli(['init'], io2)).toBe(0);
    expect(io2.out + io2.err).toContain('已存在');
    expect(readFileSync(join(dir, 'tunnel_ed25519'), 'utf8')).toBe(key);
  });

  it('server-setup --print renders the script with the tunnel key', async () => {
    await runCli(['init'], memIO());
    const io = memIO();
    expect(await runCli(['server-setup', '--print'], io)).toBe(0);
    const pub = readFileSync(join(home, '.config/herdr-web/tunnel_ed25519.pub'), 'utf8').trim();
    expect(io.out).toContain(`restrict,port-forwarding ${pub}`);
    expect(io.out).toContain("RP_ID='example.com'");
  });

  it('status prints four probes', async () => {
    await runCli(['init'], memIO());
    const io = memIO();
    const code = await runCli(['status'], io, {
      probes: {
        herdr: async () => 'ok',
        gateway: async () => 'ok',
        tunnel: async () => 'inactive',
        public: async () => 'HTTP 503',
      },
    });
    const lines = io.out.trim().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^herdr: ok/);
    expect(lines[1]).toMatch(/^gateway: ok/);
    expect(lines[2]).toMatch(/^tunnel: inactive/);
    expect(lines[3]).toMatch(/^public: HTTP 503/);
    expect(code).toBe(1);
  });
});
