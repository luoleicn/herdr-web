import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, statSync, existsSync, symlinkSync, writeFileSync } from 'node:fs';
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
  it.each([[['capture-dialog']], [['capture-dialog', 'w1:p1', '--out']], [['capture-dialog', 'w1:p1', 'extra']]])(
    'capture-dialog needs one pane and an optional --out directory (%j)', async (argv) => {
      const io = memIO();
      expect(await runCli(argv, io)).toBe(2);
      expect(io.err).toContain('capture-dialog');
    });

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

  it('enables lingering before enabling gateway and tunnel services', async () => {
    await runCli(['init'], memIO());
    const bin = join(home, 'fixture-bin');
    const calls = join(home, 'fixture-calls');
    mkdirSync(bin);
    const install = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    install('ssh-keygen', 'echo "example.com ssh-ed25519 AAAAFIXTURE"');
    install('loginctl', 'printf "loginctl %s\\n" "$1" >> "$HERDR_WEB_TEST_COMMANDS"\n[ "$1" != show-user ] || echo no');
    install('systemctl', 'printf "systemctl %s %s\\n" "$1" "$2" >> "$HERDR_WEB_TEST_COMMANDS"');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('HERDR_WEB_TEST_COMMANDS', calls);
    try {
      expect(await runCli(['install-services'], memIO())).toBe(0);
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
        'loginctl show-user', 'loginctl enable-linger', 'systemctl --user daemon-reload', 'systemctl --user enable',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('starts the gateway from the released version once there is one', async () => {
    await runCli(['init'], memIO());
    const bin = join(home, 'fixture-bin');
    mkdirSync(bin);
    const install = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    install('ssh-keygen', 'echo "example.com ssh-ed25519 AAAAFIXTURE"');
    install('loginctl', 'echo yes');
    install('systemctl', 'exit 0');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const unit = () => readFileSync(join(home, '.config/systemd/user/herdr-web.service'), 'utf8');
    try {
      expect(await runCli(['install-services'], memIO())).toBe(0);
      expect(unit()).toContain(resolve(import.meta.dirname, '../../dist/server/cli.js'));
      const releases = join(home, '.local/share/herdr-web');
      mkdirSync(join(releases, 'releases/r1'), { recursive: true });
      symlinkSync('releases/r1', join(releases, 'current'));
      expect(await runCli(['install-services'], memIO())).toBe(0);
      expect(unit()).toContain(`"${releases}/current/dist/server/cli.js" serve`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('deploy takes only --rollback and needs an earlier version to return to', async () => {
    await runCli(['init'], memIO());
    const usage = memIO();
    expect(await runCli(['deploy', '--force'], usage)).toBe(2);
    expect(usage.err).toContain('deploy');
    const io = memIO();
    expect(await runCli(['deploy', '--rollback'], io)).toBe(1);
    expect(io.err).toContain('没有可以回退的版本');
  });

  it('checks the forwarded port and local nginx separately only on explicit request', async () => {
    await runCli(['init'], memIO());
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh'), [
      '#!/bin/sh',
      'cat > "$HOME/check.sh"',
      'echo "noise /example/private"',
      'echo "forward=ok"',
      'echo "nginx_config=ok"',
      'echo "nginx_tls=http-503"',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', bin + ':' + process.env.PATH);
    try {
      const probes = { herdr: async () => 'ok', gateway: async () => 'ok', tunnel: async () => 'ok', public: async () => 'ok' };
      expect(await runCli(['status'], memIO(), { probes })).toBe(0);
      expect(existsSync(join(home, 'check.sh'))).toBe(false);
      const io = memIO();
      expect(await runCli(['status', '--proxy'], io, { probes })).toBe(1);
      expect(io.out).toContain('forward: ok');
      expect(io.out).toContain('nginx_config: ok');
      expect(io.out).toContain('nginx_tls: http-503');
      expect(io.out).not.toContain('private');
      const script = readFileSync(join(home, 'check.sh'), 'utf8');
      expect(script).toContain('nginx -t');
      expect(script).toContain('--connect-to');
      expect(script).toContain('/herdr/healthz');
      expect(script).not.toContain('reload');
    } finally {
      vi.unstubAllEnvs();
    }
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

describe('cli device management', () => {
  it('enroll prints code', async () => {
    await runCli(['init'], memIO());
    const io = memIO();
    expect(await runCli(['enroll'], io)).toBe(0);
    expect(io.out).toMatch(/绑定码：[0-9A-Z]{4}-[0-9A-Z]{4}/);
    expect(io.out).toContain('https://example.com/herdr/#/enroll');
  });

  it('revoke unknown returns 1', async () => {
    await runCli(['init'], memIO());
    const io = memIO();
    expect(await runCli(['revoke', 'nope'], io)).toBe(1);
  });

  it('devices and revoke', async () => {
    await runCli(['init'], memIO());
    const { DeviceStore } = await import('../../src/server/auth/devices.js');
    const { SessionStore } = await import('../../src/server/auth/sessions.js');
    const dir = join(home, '.config/herdr-web');
    new DeviceStore(join(dir, 'devices.json')).add({ id: 'cred-abcdef123', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: 1 });
    const token = new SessionStore(join(dir, 'sessions.json')).create('cred-abcdef123', Date.now());
    const io = memIO();
    expect(await runCli(['devices'], io)).toBe(0);
    expect(io.out).toContain('我的手机');
    expect(io.out).toContain('cred-abc');
    const io2 = memIO();
    expect(await runCli(['revoke', '我的手机'], io2)).toBe(0);
    expect(io2.out).toContain('已吊销：我的手机');
    expect(new SessionStore(join(dir, 'sessions.json')).verify(token, Date.now())).toBeNull();
    const audit = readFileSync(join(home, '.local/state/herdr-web/audit.log'), 'utf8');
    expect(audit).toContain('"action":"revoke"');
  });

  it('revoke requires an unambiguous target and devices prints full ids', async () => {
    await runCli(['init'], memIO());
    const { DeviceStore } = await import('../../src/server/auth/devices.js');
    const dir = join(home, '.config/herdr-web');
    const store = new DeviceStore(join(dir, 'devices.json'));
    store.add({ id: 'AAAAAAAA-one', name: '手机', publicKey: 'pk', counter: 0, createdAt: 1 });
    store.add({ id: 'AAAAAAAA-two', name: '手机', publicKey: 'pk', counter: 0, createdAt: 2 });
    const list = memIO();
    await runCli(['devices'], list);
    expect(list.out).toContain('AAAAAAAA-one');
    const amb = memIO();
    expect(await runCli(['revoke', '手机'], amb)).toBe(1);
    expect(amb.err).toContain('不唯一');
    expect(await runCli(['revoke', 'AAAAAAAA'], memIO())).toBe(1);
    const ok = memIO();
    expect(await runCli(['revoke', 'AAAAAAAA-tw'], ok)).toBe(0);
    expect(store.list().map((d) => d.id)).toEqual(['AAAAAAAA-one']);
  });
});
