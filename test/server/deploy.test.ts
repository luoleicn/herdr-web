import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proxyScript } from '../../src/server/deploy/diagnose.js';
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
      '-N', '-T', '-o', `IdentityFile="${key}"`, '-p', '22', '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile="${kh}"`,
      '-R', '127.0.0.1:18080:127.0.0.1:8080', '--', 'tunnel-user@203.0.113.10',
    ]);
  });

  it('probes the local TLS listener with the public hostname and classifies forwarding errors', () => {
    const config = testConfig((t) => t.replace('https://example.com', 'https://example.com:8443')
      .replace('[server]', '[server]\ntls_listen = "127.0.0.1:443"'));
    const script = proxyScript(config);
    expect(script).toContain('example.com:8443:127.0.0.1:443');
    const mock = [
      'nginx() { test "$1" = -t; }',
      'curl() { if [[ "$*" = *--connect-to* ]]; then printf "%02000d503" 0; return 63; else echo \'{"ok":true}200\'; fi; }',
    ].join('\n');
    const run = spawnSync('bash', ['-c', mock + '\n' + script], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout.trim().split('\n')).toEqual(['forward=ok', 'nginx_config=ok', 'nginx_tls=http-503']);
  });

  it('nginx locations', () => {
    const n = renderNginxLocations(testConfig());
    expect(n).toContain('location = /herdr { access_log off; return 301 https://example.com/herdr/; }');
    expect(n).toContain('if ($scheme = http) { return 301 https://example.com$request_uri; }');
    const main = n.slice(n.indexOf('location ^~ /herdr/ {'));
    expect(main).toContain('proxy_pass http://127.0.0.1:18080;');
    expect(main).toContain('proxy_buffering off;');
    expect(main).toContain('proxy_intercept_errors off;');
    expect(main).toContain('error_page 502 504 =503 @herdr_offline;');
    const live = n.slice(n.indexOf('location = /herdr/api/live {'), n.indexOf('location ^~ /herdr/ {'));
    expect(live).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(live).toContain('proxy_set_header Connection "upgrade";');
    expect(live).toContain('proxy_read_timeout 3600s;');
    expect(live).toContain('proxy_intercept_errors off;');
    expect(live).toContain('if ($scheme = http) { return 301 https://example.com$request_uri; }');
    expect(n).not.toContain('/herdr/api/echo');
    for (const block of n.split(/\nlocation /).slice(1)) {
      expect(block).toContain('access_log off;');
      if (block.includes('proxy_pass') || block.startsWith('@herdr_offline')) expect(block).toContain('error_log /dev/null crit;');
    }
    expect(n).toContain('location @herdr_offline {');
    expect(n).toContain('root /var/www/herdr-web;');
    expect(n).toContain('try_files /offline.html =503;');
    expect(n).toContain('add_header X-Herdr-Upstream-Status $upstream_status always;');
    expect(n).toContain('error_page 413 =413 @herdr_too_large;');
    expect(n).toContain('add_header X-Herdr-Proxy-Error body-too-large always;');
    expect(n).toContain('return 413 \'{"error":"too_large"}\';');
    expect(n).not.toContain('{{');
  });

  it('gives uploads their own location that streams to the gateway', () => {
    const n = renderNginxLocations(testConfig());
    const upload = n.slice(n.indexOf('location = /herdr/api/uploads {'), n.indexOf('location ^~ /herdr/ {'));
    for (const want of [
      'if ($scheme = http) { return 301 https://example.com$request_uri; }',
      'proxy_pass http://127.0.0.1:18080;',
      'proxy_request_buffering off;',
      'proxy_buffering off;',
      'client_max_body_size 21m;',
      'error_page 502 504 =503 @herdr_offline;',
    ]) expect(upload, want).toContain(want);
    expect(n.slice(n.indexOf('location ^~ /herdr/ {'))).toContain('client_max_body_size 64k;');
    // 共享站点和独立站点都 include 同一份 locations.conf
    expect(setupScript()).toContain('location = /herdr/api/uploads {');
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
      'BACKUP_DIR=/var/backups/herdr-web',
      'AllowStreamLocalForwarding no',
      'PermitTunnel no',
      'GatewayPorts no',
      'ForceCommand %s',
      'rc-service sshd reload',
      'adduser -S -D',
      '*/nologin|*/false)',
      `restrict,port-forwarding ${pub}`,
      'Match User $TUNNEL_USER',
      'AllowTcpForwarding remote',
      'PermitTTY no',
      'X11Forwarding no',
      'AllowAgentForwarding no',
      'PasswordAuthentication no',
      'ClientAliveInterval 15',
      'ClientAliveCountMax 2',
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
    expect(u.gateway).toContain('ExecStart=":/env/bin/node" "/repo/dist/server/cli.js" serve');
    expect(u.gateway).toContain('Restart=always');
    expect(u.tunnel).toContain('ExecStart=":/usr/bin/ssh" "-N" "-T"');
    expect(u.tunnel).toContain('StartLimitIntervalSec=0');
    expect(u.tunnel).toContain('Restart=always');
    expect(u.tunnel).toContain('RestartSec=5');
    expect(u.tunnel).toContain('RestartSteps=5');
    expect(u.tunnel).toContain('RestartMaxDelaySec=60');
    for (const unit of [u.gateway, u.tunnel]) {
      expect(unit).toContain('WantedBy=default.target');
      expect(unit).not.toContain('{{');
    }
  });

  it('escapes paths through systemd and OpenSSH separately', () => {
    const u = renderUnits(testConfig(), {
      nodePath: '/env 50%/bin/node', cliPath: '/repo with spaces/dist/server/cli.js', sshPath: '/usr/bin/ssh',
      keyPath: '/key space/50% key', knownHostsPath: '/key space/known 50% hosts',
    });
    expect(u.gateway).toContain('ExecStart=":/env 50%%/bin/node" "/repo with spaces/dist/server/cli.js" serve');
    expect(u.tunnel).toContain('"IdentityFile=\\"/key space/50%%%% key\\""');
    expect(u.tunnel).toContain('"UserKnownHostsFile=\\"/key space/known 50%%%% hosts\\""');
  });

  it('offline page', () => {
    const html = readOfflineHtml();
    expect(html).toContain('电脑离线');
    expect(html).toContain('herdr-web 暂时连不上你的电脑，每 30 秒自动重试。');
    expect(html).toContain('<meta http-equiv="refresh" content="30">');
    expect(html).toContain("localStorage.getItem('herdr-web:language')");
    expect(html).toContain('Computer offline');
    expect(html).not.toMatch(/<script[^>]*src=/);
    expect(html).toContain('prefers-color-scheme');
  });

  it('refuses dangerous tunnel users', () => {
    const render = (user: string, admin = 'root') =>
      renderServerSetup(
        testConfig((t) => t.replace('tunnel_user = "tunnel-user"', `tunnel_user = "${user}"`).replace('admin_user = "root"', `admin_user = "${admin}"`)),
        { tunnelPublicKey: pub, nginxLocations: '', offlineHtml: '' },
      );
    expect(() => render('root')).toThrow(/tunnel_user/);
    expect(() => render('ops', 'ops')).toThrow(/tunnel_user/);
    expect(() => render('Bad User')).toThrow(/tunnel_user/);
    expect(() => render('tunnel-user')).not.toThrow();
  });

  it('keeps backups out of config directories', () => {
    const s = setupScript();
    expect(s).not.toMatch(/cp -p "\$(SSHD_CONF|NGINX_CONF)" "\$(SSHD_CONF|NGINX_CONF)\.herdr-web/);
  });

  it('finds the server_name line in common layouts', () => {
    const s = setupScript();
    const rpLine = s.split('\n').find((l) => l.trim().startsWith('RP_RE='))!;
    const grepLine = s.split('\n').find((l) => l.trim().startsWith('LINES=$(grep'))!;
    const dir = mkdtempSync(join(tmpdir(), 'hw-nginx-'));
    const check = (conf: string) => {
      writeFileSync(join(dir, 'nginx.conf'), conf);
      const script = `RP_ID='example.com'\nNGINX_CONF='${join(dir, 'nginx.conf')}'\n${rpLine.trim()}\n${grepLine.trim()}\nprintf '%s' "$LINES"`;
      return spawnSync('bash', ['-c', script], { encoding: 'utf8' }).stdout.trim();
    };
    expect(check('server {\n  server_name example.com;\n}')).toBe('2');
    expect(check('server {\n  server_name  localhost example.com;\n}')).toBe('2');
    expect(check('server {\n  server_name example.com www.example.com;\n}')).toBe('2');
    expect(check('server {\n  server_name www.example.com;\n}')).toBe('');
    expect(check('server {\n  # server_name example.com;\n}')).toBe('');
    expect(check('server {\n  server_name example.com.evil;\n}')).toBe('');
  });

  const dedicated = () =>
    renderServerSetup(
      testConfig((t) => t.replace('[server]', '[server]\nsite_mode = "dedicated"\ntls_listen = "127.0.0.1:8443"')),
      { tunnelPublicKey: pub, nginxLocations: 'LOCATIONS', offlineHtml: '' },
    );

  it('dedicated mode renders its own site', () => {
    const s = dedicated();
    for (const want of [
      "SITE_MODE='dedicated'",
      'listen 127.0.0.1:8443 ssl@HTTP2_LISTEN@;',
      'include /etc/nginx/herdr-web/site.conf;',
      '/var/www/herdr-web/acme',
      '/etc/cron.d/herdr-web-cert',
      '/etc/periodic/daily/herdr-web-cert',
      '--server letsencrypt',
      'certbot certonly --webroot',
      'location = / { return 302 /herdr/; }',
      'absolute_redirect off;',
    ]) expect(s, want).toContain(want);
  });

  it('dedicated mode reuses gateway connections, shared mode has no place to define the upstream', () => {
    const own = testConfig((t) => t.replace('[server]', '[server]\nsite_mode = "dedicated"'));
    const locations = renderNginxLocations(own);
    expect(locations.match(/proxy_pass http:\/\/herdr_web;/g)).toHaveLength(3);
    expect(locations).not.toContain('127.0.0.1:18080');
    // 不清空 Connection 头，nginx 就会在每个请求后断开
    expect(locations.match(/proxy_set_header Connection "";/g)).toHaveLength(2);
    expect(dedicated()).toMatch(/upstream herdr_web \{\n\s+server 127\.0\.0\.1:18080;\n\s+keepalive 4;\n\}/);
    expect(renderNginxLocations(testConfig())).not.toContain('herdr_web;');
  });

  it('uses the public port for HTTP redirects and uses the same authority at the gateway', () => {
    const config = testConfig((t) => t.replace('https://example.com', 'https://example.com:8443'));
    const nginxLocations = renderNginxLocations(config);
    const script = renderServerSetup(config, { tunnelPublicKey: pub, nginxLocations, offlineHtml: '' });
    expect(nginxLocations.match(/https:\/\/example\.com:8443\$request_uri/g)).toHaveLength(3);
    expect(nginxLocations.match(/proxy_set_header Host \$http_host;/g)).toHaveLength(3);
    expect(nginxLocations).toContain('location = /herdr { access_log off; return 301 https://example.com:8443/herdr/; }');
    expect(script).toContain('return 301 https://example.com:8443$request_uri;');
    expect(script).toContain('listen 8443 ssl@HTTP2_LISTEN@;');
  });

  it.each([
    ['1.24.0', '--with-http_v2_module', ' http2|'],
    ['1.25.1', '--with-http_v2_module', '|    http2 on;'],
    ['1.26.0', '--with-http_ssl_module', '|'],
  ])('selects HTTP/2 syntax for nginx %s', (version, flags, expected) => {
    const s = dedicated();
    const fns = s.slice(s.indexOf('# BEGIN functions'), s.indexOf('# END functions'));
    const r = spawnSync('bash', ['-c', `${fns}
nginx() { printf '%s\\n' 'nginx version: nginx/${version}' 'configure arguments: ${flags}' >&2; }
nginx_http2
printf '%s|%s' "$HTTP2_LISTEN" "$HTTP2_DIRECTIVE"
`], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(expected);
  });

  it('dedicated self-check verifies the certificate without depending on the gateway', () => {
    const s = dedicated();
    const check = s.slice(s.indexOf('== 4/4'));
    expect(check).toContain('"https://$RP_ID:$TLS_PORT/"');
    expect(check).toMatch(/for i in \$\(seq 1 10\)[\s\S]*\[ "\$CODE" = 302 \] && break[\s\S]*sleep 0\.5/);
    expect(check).not.toContain('/herdr/healthz');
  });

  it('dedicated script is valid bash', () => {
    expect(spawnSync('bash', ['-n'], { input: dedicated() }).status).toBe(0);
  });

  const transactionHarness = (body: string) => {
    const s = dedicated();
    const fns = s.slice(s.indexOf('# BEGIN functions'), s.indexOf('# END functions'));
    const traps = s.slice(s.indexOf('# BEGIN traps'), s.indexOf('# END traps'));
    return `set -euo pipefail
D=$1
${fns}
MANAGED=()
BACKUP_DIR="$D"
LOCK_FILE="$D/.setup.lock"
LOCK_DIR="$D/.setup-lock"
TRANSACTION="$D/backup"
mkdir "$TRANSACTION"
SSH_CHANGED=no
NGINX_CHANGED=yes
SSH_DIR_CREATED=no
ACCOUNT_CREATED=no
nginx() { echo "nginx output $*" >&2; printf '%s\n' "$*" >> "$D/nginx.calls"; }
acquire_lock
${traps}
${body}`;
  };

  it('restores existing files and removes new files on a failed transaction', () => {
    expect(dedicated()).toContain('trap finish EXIT');
    const dir = mkdtempSync(join(tmpdir(), 'hw-rollback-'));
    writeFileSync(join(dir, 'harness.sh'), transactionHarness(`printf 'old' > "$D/site"
ln -s site "$D/cert"
remember_file "$D/site"
remember_file "$D/cert"
remember_file "$D/cron"
printf 'new' > "$D/site"
rm "$D/cert"
printf 'new' > "$D/cert"
printf 'new' > "$D/cron"
false
`));
    const r = spawnSync('bash', [join(dir, 'harness.sh'), dir], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('已恢复本次修改的文件');
    expect(readFileSync(join(dir, 'site'), 'utf8')).toBe('old');
    expect(readlinkSync(join(dir, 'cert'))).toBe('site');
    expect(existsSync(join(dir, 'cron'))).toBe(false);
    expect(existsSync(join(dir, '.setup-lock'))).toBe(false);
  });

  it('removes the home directory only of a tunnel account this run created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-userdel-'));
    writeFileSync(join(dir, 'harness.sh'), transactionHarness(`TUNNEL_USER=fixturetun
ACCOUNT_CREATED=yes
userdel() { printf '%s\n' "$*" >> "$D/userdel.calls"; }
false
`));
    spawnSync('bash', [join(dir, 'harness.sh'), dir], { encoding: 'utf8' });
    expect(readFileSync(join(dir, 'userdel.calls'), 'utf8').trim()).toBe('-r fixturetun');
  });

  it('keeps the first backup when pruning old transactions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-prune-'));
    const fns = dedicated().slice(dedicated().indexOf('# BEGIN functions'), dedicated().indexOf('# END functions'));
    const names = Array.from({ length: 8 }, (_, i) => `setup.2026120${i}000000.x${i}`);
    for (const n of names) {
      mkdirSync(join(dir, n));
      writeFileSync(join(dir, n, 'complete'), '');
    }
    const r = spawnSync('bash', ['-c', `${fns}\nBACKUP_DIR="$1"\nprune_backups`, 'prune', dir], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const left = names.filter((n) => existsSync(join(dir, n)));
    expect(left).toEqual([names[0], ...names.slice(3)]);
  });

  it('rolls back and releases the lock when the SSH session drops mid-run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-sigpipe-'));
    writeFileSync(join(dir, 'harness.sh'), transactionHarness(`printf old > "$D/site"
remember_file "$D/site"
printf new > "$D/site"
sleep 0.3
echo "== 3/4 nginx"
echo "== 4/4"
touch "$TRANSACTION/complete"
`));
    // 读端立刻退出，模拟 ssh 断开：之后的任何输出都会遇到断开的管道
    spawnSync('bash', ['-c', `bash "$1/harness.sh" "$1" 2>&1 | true`, 'pipe-test', dir], { encoding: 'utf8' });
    expect(readFileSync(join(dir, 'site'), 'utf8')).toBe('old');
    expect(readFileSync(join(dir, 'nginx.calls'), 'utf8').split('\n')).toEqual(expect.arrayContaining(['-t', '-s reload']));
    expect(existsSync(join(dir, '.setup-lock'))).toBe(false);
    expect(spawnSync('bash', ['-c', `${dedicated().slice(dedicated().indexOf('# BEGIN functions'), dedicated().indexOf('# END functions'))}
BACKUP_DIR="$1"; LOCK_FILE="$1/.setup.lock"; LOCK_DIR="$1/.setup-lock"; acquire_lock && echo locked`, 'relock', dir], { encoding: 'utf8' }).stdout.trim()).toBe('locked');
  });

  it('names the lock when another transaction holds it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-lock-'));
    const fns = dedicated().slice(dedicated().indexOf('# BEGIN functions'), dedicated().indexOf('# END functions'));
    const r = spawnSync('bash', ['-c', `${fns}
BACKUP_DIR="$1"; LOCK_FILE="$1/.setup.lock"; LOCK_DIR="$1/.setup-lock"
acquire_lock
( acquire_lock ) 2>&1`, 'lock-test', dir], { encoding: 'utf8' });
    expect(r.stdout).toContain('.setup.lock');
  });

  it('never deletes a managed file before its backup copy is in place', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hw-restore-'));
    writeFileSync(join(dir, 'harness.sh'), transactionHarness(`printf old > "$D/sshd_config"
remember_file "$D/sshd_config"
printf new > "$D/sshd_config"
chmod 000 "$TRANSACTION/0"
false
`));
    const r = spawnSync('bash', [join(dir, 'harness.sh'), dir], { encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(dir, 'sshd_config'))).toBe(true);
    expect(r.stderr).toContain('回滚未完全成功');
  });

  it('moves the include from the shared site to the end of the http block', () => {
    const s = dedicated();
    const fns = s.slice(s.indexOf('# BEGIN functions'), s.indexOf('# END functions'));
    const dir = mkdtempSync(join(tmpdir(), 'hw-site-'));
    const conf = join(dir, 'nginx.conf');
    writeFileSync(
      conf,
      'events {}\nhttp {\n  server {\n    server_name www.example.com;\n        include /etc/nginx/herdr-web/locations.conf;\n    #location /x {\n  }\n}\n',
    );
    const r = spawnSync(
      'bash',
      ['-c', `set -euo pipefail\nNGINX_CONF='${conf}'\n${fns}\nremove_shared_include\ninsert_site_include\ninsert_site_include`],
      { encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(conf, 'utf8')).toBe(
      'events {}\nhttp {\n  server {\n    server_name www.example.com;\n    #location /x {\n  }\n    include /etc/nginx/herdr-web/site.conf;\n}\n',
    );
  });
});
