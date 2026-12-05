import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTunnelArgs } from '../../src/server/deploy/tunnel.js';
import {
  renderNginxLocations,
  renderServerSetup,
  renderUnits,
  readOfflineHtml,
} from '../../src/server/deploy/render.js';
import { testConfig } from '../helpers/config.js';

const key = '/k/tunnel_ed25519';
const kh = '/k/known_hosts';
const pub = 'ssh-ed25519 AAAATESTKEY herdr-web-tunnel';

function setupScript(): string {
  const c = testConfig();
  return renderServerSetup(c, {
    tunnelPublicKey: pub,
    nginxLocations: renderNginxLocations(c),
    offlineHtml: readOfflineHtml(),
  });
}

describe('deploy rendering', () => {
  it('tunnel args exact', () => {
    expect(buildTunnelArgs(testConfig(), { keyPath: key, knownHostsPath: kh })).toEqual([
      '-N', '-T', '-i', key, '-p', '22', '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${kh}`,
      '-R', '127.0.0.1:18080:127.0.0.1:8080', 'tunnel-user@203.0.113.10',
    ]);
  });

  it('nginx locations', () => {
    const n = renderNginxLocations(testConfig());
    expect(n).toContain('location = /herdr { return 301 /herdr/; }');
    expect(n).toContain('if ($scheme = http) { return 301 https://$host$request_uri; }');
    const main = n.slice(n.indexOf('location ^~ /herdr/ {'));
    expect(main).toContain('proxy_pass http://127.0.0.1:18080;');
    expect(main).toContain('proxy_buffering off;');
    expect(main).toContain('error_page 502 504 =503 @herdr_offline;');
    const live = n.slice(n.indexOf('location = /herdr/api/live {'), n.indexOf('location = /herdr/api/echo {'));
    expect(live).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(live).toContain('proxy_set_header Connection "upgrade";');
    expect(live).toContain('proxy_read_timeout 3600s;');
    expect(live).toContain('if ($scheme = http) { return 301 https://$host$request_uri; }');
    const echo = n.slice(n.indexOf('location = /herdr/api/echo {'), n.indexOf('location ^~ /herdr/ {'));
    expect(echo).toContain('location = /herdr/api/echo {');
    expect(echo).toContain('proxy_set_header Connection "upgrade";');
    expect(n).toContain('location @herdr_offline {');
    expect(n).toContain('root /var/www/herdr-web;');
    expect(n).toContain('try_files /offline.html =503;');
    expect(n).not.toContain('{{');
  });

  it('server setup script', () => {
    const s = setupScript();
    expect(s).not.toContain('{{');
    const dir = mkdtempSync(join(tmpdir(), 'hw-setup-'));
    writeFileSync(join(dir, 's.sh'), s);
    expect(spawnSync('bash', ['-n', join(dir, 's.sh')]).status).toBe(0);
    for (const needle of [
      '# BEGIN herdr-web',
      '# END herdr-web',
      'nginx -t',
      'sshd -t',
      '.herdr-web.bak.',
      `restrict,port-forwarding ${pub}`,
      'Match User $TUNNEL_USER',
      'AllowTcpForwarding remote',
      'PermitTTY no',
      'X11Forwarding no',
      'AllowAgentForwarding no',
      'PasswordAuthentication no',
      'ClientAliveInterval 30',
      'ClientAliveCountMax 3',
      'PermitListen 127.0.0.1:$REMOTE_PORT',
      "TUNNEL_USER='tunnel-user'",
      "REMOTE_PORT='18080'",
      "RP_ID='example.com'",
      'include /etc/nginx/herdr-web/locations.conf;',
    ]) {
      expect(s, needle).toContain(needle);
    }
    expect(s).toContain('proxy_pass http://127.0.0.1:18080;');
    expect(s).toContain('电脑离线');
  });

  it('units', () => {
    const u = renderUnits(testConfig(), {
      nodePath: '/env/bin/node',
      cliPath: '/repo/dist/server/cli.js',
      sshPath: '/usr/bin/ssh',
      keyPath: key,
      knownHostsPath: kh,
    });
    expect(u.gateway).toContain('ExecStart=/env/bin/node /repo/dist/server/cli.js serve');
    expect(u.gateway).toContain('Restart=always');
    const args = buildTunnelArgs(testConfig(), { keyPath: key, knownHostsPath: kh });
    expect(u.tunnel).toContain(`ExecStart=/usr/bin/ssh ${args.join(' ')}`);
    expect(u.tunnel).toContain('Restart=always');
    expect(u.tunnel).toContain('RestartSec=5');
    for (const unit of [u.gateway, u.tunnel]) {
      expect(unit).toContain('WantedBy=default.target');
      expect(unit).not.toContain('{{');
    }
  });

  it('offline page', () => {
    const html = readOfflineHtml();
    expect(html).toContain('电脑离线');
    expect(html).toContain('herdr-web 暂时连不上你的电脑，稍后再试。');
    expect(html).not.toContain('<script');
    expect(html).toContain('prefers-color-scheme');
  });
});
