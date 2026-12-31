import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config } from '../config.js';
import { buildTunnelArgs } from './tunnel.js';

const templatesDir = resolve(import.meta.dirname, '../../../deploy/templates');

function template(name: string): string {
  return readFileSync(resolve(templatesDir, name), 'utf8');
}

function fill(tmpl: string, values: Record<string, string>): string {
  const out = tmpl.replace(/\{\{([A-Z_]+)\}\}/g, (m, key: string) => {
    const v = values[key];
    if (v === undefined) throw new Error(`template value missing: ${key}`);
    return v;
  });
  if (out.includes('{{')) throw new Error('unrendered placeholder left in template');
  return out;
}

export function readOfflineHtml(): string {
  return template('offline.html');
}

/** 需要 WebSocket 升级的路径。 */
export const WS_PATHS = ['/herdr/api/live'];

const UPSTREAM = 'herdr_web';

/** 独立站点经 upstream 复用连接。共享站点的 locations.conf 在别人的 server 块里，那里不能定义 upstream，直接转发。 */
function proxyTarget(c: Config): string {
  return c.server.siteMode === 'dedicated' ? `http://${UPSTREAM}` : `http://127.0.0.1:${c.server.remotePort}`;
}

function wsLocation(path: string, target: string, origin: string): string {
  return [
    `location = ${path} {`,
    '    access_log off;',
    '    error_log /dev/null crit;',
    `    if ($scheme = http) { return 301 ${origin}$request_uri; }`,
    `    proxy_pass ${target};`,
    '    proxy_http_version 1.1;',
    '    proxy_set_header Host $http_host;',
    '    proxy_set_header Upgrade $http_upgrade;',
    '    proxy_set_header Connection "upgrade";',
    '    proxy_connect_timeout 3s;',
    '    proxy_read_timeout 3600s;',
    '    proxy_send_timeout 3600s;',
    '    proxy_buffering off;',
    '    proxy_intercept_errors off;',
    '    error_page 413 =413 @herdr_too_large;',
    '    error_page 502 504 =503 @herdr_offline;',
    '}',
  ].join('\n');
}

export function renderNginxLocations(c: Config): string {
  return fill(template('nginx-locations.conf.tmpl'), {
    RP_ID: c.rpId,
    PUBLIC_ORIGIN: c.publicOrigin,
    PROXY_TARGET: proxyTarget(c),
    WS_LOCATIONS: WS_PATHS.map((p) => wsLocation(p, proxyTarget(c), c.publicOrigin)).join('\n\n'),
  });
}

export function renderServerSetup(
  c: Config,
  p: { tunnelPublicKey: string; nginxLocations: string; offlineHtml: string },
): string {
  const key = p.tunnelPublicKey.trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( \S+)?$/.test(key)) throw new Error('tunnel public key is not an ssh-ed25519 key');
  for (const [name, v] of [['RP_ID', c.rpId], ['TUNNEL_USER', c.server.tunnelUser], ['NGINX_CONF', c.server.nginxConf]] as const) {
    if (v.includes("'")) throw new Error(`${name} must not contain quotes`);
  }
  const user = c.server.tunnelUser;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user) || user === 'root' || user === c.server.adminUser) {
    throw new Error('tunnel_user 必须是一个专用的新账号名（小写字母开头，不能是 root 或 admin_user）');
  }
  return fill(template('server-setup.sh.tmpl'), {
    TUNNEL_USER: c.server.tunnelUser,
    REMOTE_PORT: String(c.server.remotePort),
    RP_ID: c.rpId,
    NGINX_CONF: c.server.nginxConf,
    TUNNEL_PUBKEY: key,
    NGINX_LOCATIONS: p.nginxLocations.trimEnd(),
    OFFLINE_HTML: p.offlineHtml.trimEnd(),
    SITE_MODE: c.server.siteMode,
    TLS_LISTEN: c.server.tlsListen,
    SITE_HTTP: fill(template('nginx-site-http.conf.tmpl'), {
      RP_ID: c.rpId, PUBLIC_ORIGIN: c.publicOrigin, UPSTREAM, REMOTE_PORT: String(c.server.remotePort),
    }).trimEnd(),
    SITE_TLS: fill(template('nginx-site-tls.conf.tmpl'), { RP_ID: c.rpId, TLS_LISTEN: c.server.tlsListen }).trimEnd(),
  });
}

function unitArg(arg: string): string {
  if (/[\u0000-\u001f\u007f]/.test(arg)) throw new Error('Invalid character in service path or argument');
  return `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
}

export function renderUnits(
  c: Config,
  p: { nodePath: string; cliPath: string; sshPath: string; keyPath: string; knownHostsPath: string },
): { gateway: string; tunnel: string } {
  return {
    gateway: fill(template('herdr-web.service.tmpl'), { NODE: unitArg(`:${p.nodePath}`), CLI: unitArg(p.cliPath) }),
    tunnel: fill(template('herdr-web-tunnel.service.tmpl'), {
      SSH: unitArg(`:${p.sshPath}`),
      ARGS: buildTunnelArgs(c, { keyPath: p.keyPath, knownHostsPath: p.knownHostsPath }).map(unitArg).join(' '),
    }),
  };
}
