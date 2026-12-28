import { testConfig } from '../helpers/config.js';
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { loadConfig, loadSatelliteConfig, defaultConfigPath, expandHome } from '../../src/server/config.js';

const example = readFileSync(new URL('../../config.example.toml', import.meta.url), 'utf8');

function writeTmp(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'hw-config-'));
  const file = join(dir, 'config.toml');
  writeFileSync(file, content);
  return file;
}

describe('config', () => {
  afterEach(() => {
    delete process.env.HERDR_WEB_CONFIG;
  });

  it('loads example', () => {
    const c = loadConfig(writeTmp(example));
    expect(c.rpId).toBe('example.com');
    expect(c.publicOrigin).toBe('https://example.com');
    expect(c.basePath).toBe('/herdr');
    expect(c.gateway.host).toBe('127.0.0.1');
    expect(c.gateway.port).toBe(8080);
    expect(c.server.remotePort).toBe(18080);
    expect(c.server.tunnelUser).toBe('tunnel-user');
    expect(isAbsolute(c.paths.dataDir)).toBe(true);
    expect(c.paths.dataDir).toBe(join(homedir(), '.config/herdr-web'));
    expect(c.herdr.socket).toBe(join(homedir(), '.config/herdr/herdr.sock'));
  });

  it('keeps phone uploads under the system temp directory unless upload_dir moves them', () => {
    const uid = process.getuid?.() ?? 'user';
    expect(loadConfig(writeTmp(example)).paths.uploadDir).toBe(join(tmpdir(), `herdr-web-${uid}`, 'uploads'));
    const moved = example.replace('# upload_dir = "~/.cache/herdr-web/uploads"', 'upload_dir = "~/.cache/herdr-web/uploads"');
    expect(loadConfig(writeTmp(moved)).paths.uploadDir).toBe(join(homedir(), '.cache/herdr-web/uploads'));
    const relative = example.replace('# upload_dir = "~/.cache/herdr-web/uploads"', 'upload_dir = "uploads"');
    expect(() => loadConfig(writeTmp(relative))).toThrow(/upload_dir/);
  });

  it('rejects non-https origin except localhost', () => {
    expect(() =>
      loadConfig(writeTmp(example.replace('https://example.com', 'http://example.com'))),
    ).toThrow(/public_origin/);
    const c = loadConfig(writeTmp(example.replace('https://example.com', 'http://localhost:8080')));
    expect(c.rpId).toBe('localhost');
  });

  it('rejects missing required', () => {
    const noHost = example.replace('host = "203.0.113.10"', '');
    expect(() => loadConfig(writeTmp(noHost))).toThrow(/server\.host/);
  });

  it('uses defaults for paths', () => {
    const minimal = example.replace(/\[paths\][\s\S]*$/, '');
    const c = loadConfig(writeTmp(minimal));
    expect(c.paths.stateDir).toBe(join(homedir(), '.local/state/herdr-web'));
  });

  it('env override', () => {
    process.env.HERDR_WEB_CONFIG = '/tmp/x.toml';
    expect(defaultConfigPath()).toBe('/tmp/x.toml');
    delete process.env.HERDR_WEB_CONFIG;
    expect(defaultConfigPath()).toBe(join(homedir(), '.config/herdr-web/config.toml'));
  });

  it('has no debug section', () => {
    expect(loadConfig(writeTmp(example))).not.toHaveProperty('debug');
  });

  it('only enables a user task for usage when explicitly configured', () => {
    expect(testConfig().usage.runner).toBe('direct');
    expect(testConfig((text) => text + '\n[usage]\nrunner = "systemd-user"').usage.runner).toBe('systemd-user');
    expect(() => testConfig((text) => text + '\n[usage]\nrunner = "other"')).toThrow(/usage.runner/);
  });

  it('expands home', () => {
    expect(expandHome('~/a')).toBe(join(homedir(), 'a'));
    expect(expandHome('/abs')).toBe('/abs');
  });

  it('site mode defaults to shared', () => {
    const c = testConfig();
    expect(c.server.siteMode).toBe('shared');
    expect(c.server.tlsListen).toBe('443');
  });

  it('accepts dedicated mode and validates tls_listen', () => {
    const ded = (extra: string) => testConfig((t) => t.replace('[server]', `[server]\n${extra}`));
    expect(ded('site_mode = "dedicated"\ntls_listen = "127.0.0.1:8443"').server).toMatchObject({
      siteMode: 'dedicated',
      tlsListen: '127.0.0.1:8443',
    });
    expect(() => ded('site_mode = "both"')).toThrow(/site_mode/);
    expect(() => ded('tls_listen = "443; evil"')).toThrow(/tls_listen/);
    expect(() => ded('tls_listen = "65536"')).toThrow(/tls_listen/);
    expect(() => ded('tls_listen = "999.0.0.1:443"')).toThrow(/tls_listen/);
  });

  it('defaults TLS to the public origin port while keeping the passkey RP ID hostname-only', () => {
    const c = testConfig((t) => t.replace('https://example.com', 'https://example.com:8443'));
    expect(c.rpId).toBe('example.com');
    expect(c.server.tlsListen).toBe('8443');
  });

  it('reads remote machines, defaulting the ssh target to the name', () => {
    expect(loadConfig(writeTmp(example)).machines).toEqual([]);
    const c = loadConfig(writeTmp(`${example}
[[machines]]
name = "build-box"
[[machines]]
name = "gpu-box"
ssh = "me@gpu.example.com"
node = "/opt/node/bin/node"
[[machines]]
name = "bare-box"
node = "bundled"
`));
    expect(c.machines).toEqual([
      { name: 'build-box', ssh: 'build-box' },
      { name: 'gpu-box', ssh: 'me@gpu.example.com', node: '/opt/node/bin/node' },
      { name: 'bare-box', ssh: 'bare-box', node: 'bundled' },
    ]);
  });

  it.each([
    ['name = "bad~name"', 'machines.name'],
    ['name = "build-box"\nssh = "-oProxyCommand=touch /tmp/x"', 'machines.ssh'],
    ['name = "build-box"\nssh = "host; rm -rf ~"', 'machines.ssh'],
    ['name = "build-box"\nnode = "node; rm -rf ~"', 'machines.node'],
    ['name = "build-box"\n[[machines]]\nname = "build-box"', 'duplicate'],
  ])('rejects an unsafe or repeated machine entry (%s)', (entry, message) => {
    expect(() => loadConfig(writeTmp(`${example}\n[[machines]]\n${entry}\n`))).toThrow(message);
  });

  it('runs the remote helper without a config file, in directories of its own', () => {
    const c = loadSatelliteConfig(join(mkdtempSync(join(tmpdir(), 'hw-sat-')), 'missing.toml'));
    expect(c.herdr.socket).toBe(join(homedir(), '.config/herdr/herdr.sock'));
    expect(c.paths.dataDir).toBe(join(homedir(), '.config/herdr-web-satellite'));
    expect(c.paths.stateDir).toBe(join(homedir(), '.local/state/herdr-web-satellite'));
    expect(c.paths.uploadDir).toContain('herdr-web-satellite-');
    expect(c.machines).toEqual([]);
    const moved = loadSatelliteConfig(writeTmp('[herdr]\nsocket = "/run/herdr.sock"\n[paths]\nclaude_projects = "/data/claude"\n'));
    expect(moved.herdr.socket).toBe('/run/herdr.sock');
    expect(moved.paths.claudeProjects).toBe('/data/claude');
  });

  it('reads launch.agents and rejects unknown kinds', () => {
    expect(testConfig().launch.agents).toBeNull();
    expect(testConfig((t) => `${t}\n[launch]\nagents = ["codex", "agy"]\n`).launch.agents).toEqual(['codex', 'agy']);
    expect(() => testConfig((t) => `${t}\n[launch]\nagents = ["gemini"]\n`)).toThrow('launch.agents');
    expect(() => testConfig((t) => `${t}\n[launch]\nagents = "claude"\n`)).toThrow('launch.agents');
  });

  it('rejects unsafe server host/user values and normalizes upload_dir trailing slashes', () => {
    expect(() => testConfig((t) => t.replace('host = "203.0.113.10"', 'host = "-oProxyCommand=id"'))).toThrow(/server\.host/);
    expect(() => testConfig((t) => t.replace('admin_user = "root"', 'admin_user = "-bad"'))).toThrow(/server\.admin_user/);
    expect(() => testConfig((t) => t.replace('tunnel_user = "tunnel-user"', 'tunnel_user = "bad user"'))).toThrow(/server\.tunnel_user/);
    const slash = example.replace('# upload_dir = "~/.cache/herdr-web/uploads"', 'upload_dir = "~/.cache/herdr-web/uploads///"');
    expect(loadConfig(writeTmp(slash)).paths.uploadDir).toBe(join(homedir(), '.cache/herdr-web/uploads'));
  });
});
