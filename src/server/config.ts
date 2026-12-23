import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { LAUNCH_KINDS, type LaunchKind } from '../shared/types.js';

export interface Config {
  publicOrigin: string;
  rpId: string;
  basePath: '/herdr';
  displayName: string;
  gateway: { host: '127.0.0.1'; port: number };
  herdr: { socket: string };
  server: {
    host: string;
    sshPort: number;
    adminUser: string;
    tunnelUser: string;
    remotePort: number;
    nginxConf: string;
    /** shared：把 /herdr/ 插进已有的同名站点；dedicated：为 public_origin 的主机名生成独立站点。 */
    siteMode: 'shared' | 'dedicated';
    /** dedicated 模式下 nginx 监听 TLS 的地址，如 "443" 或 "127.0.0.1:8443"。 */
    tlsListen: string;
  };
  paths: { dataDir: string; stateDir: string; claudeProjects: string; codexSessions: string; agyBrain: string; imageRoots: string[]; uploadDir: string };
  /** agents：写死可以新建的 agent，写了就不再用登录 shell 检测；null 表示自动检测。 */
  launch: { agents: LaunchKind[] | null };
  usage: { runner: 'direct' | 'systemd-user' };
}

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function defaultConfigPath(): string {
  return process.env.HERDR_WEB_CONFIG || join(homedir(), '.config/herdr-web/config.toml');
}

type Table = Record<string, unknown>;

function table(root: Table, key: string): Table {
  const v = root[key];
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Table) : {};
}

function str(t: Table, key: string, name: string, fallback?: string): string {
  const v = t[key];
  if (typeof v === 'string' && v.length > 0) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`config: missing or invalid ${name}`);
}

function port(t: Table, key: string, name: string): number {
  const v = t[key];
  if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65536) return v;
  throw new Error(`config: missing or invalid ${name}`);
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const RP_ID_RE = /^[A-Za-z0-9.-]+$/;
const ADMIN_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const TUNNEL_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

function parseOrigin(raw: string): { origin: string; rpId: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('config: invalid public_origin');
  }
  const local = url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('config: public_origin must be https (http allowed only for localhost)');
  }
  if (!RP_ID_RE.test(url.hostname)) {
    throw new Error('config: invalid public_origin hostname');
  }
  return { origin: url.origin, rpId: url.hostname };
}

function checkedStr(t: Table, key: string, name: string, re: RegExp): string {
  const v = str(t, key, name);
  if (!re.test(v)) throw new Error(`config: invalid ${name}`);
  return v;
}

function siteMode(t: Table): 'shared' | 'dedicated' {
  const v = t.site_mode ?? 'shared';
  if (v === 'shared' || v === 'dedicated') return v;
  throw new Error('config: server.site_mode must be "shared" or "dedicated"');
}

function tlsListen(t: Table, publicOrigin: string): string {
  const v = t.tls_listen ?? (new URL(publicOrigin).port || '443');
  const match = typeof v === 'string' ? /^(?:(\d{1,3}(?:\.\d{1,3}){3}):)?(\d{1,5})$/.exec(v) : null;
  if (match && (!match[1] || isIPv4(match[1])) && Number(match[2]) > 0 && Number(match[2]) <= 65535) return v as string;
  throw new Error('config: invalid server.tls_listen (e.g. "443" or "127.0.0.1:8443")');
}

function imageRoots(t: Table): string[] {
  const roots = t.image_roots ?? [];
  if (!Array.isArray(roots) || roots.length > 8 || roots.some((root) => typeof root !== 'string' || !/^(?:\/|~\/).+/.test(root))) {
    throw new Error('config: paths.image_roots must be a list of up to eight absolute directories');
  }
  return (roots as string[]).map(expandHome);
}

/** 手机上传文件的目录；默认在系统临时目录下、按用户区分。服务管理器给每个进程单独 /tmp 时可以改到别处。 */
function uploadDir(t: Table): string {
  const v = t.upload_dir;
  if (v === undefined) return join(tmpdir(), `herdr-web-${process.getuid?.() ?? 'user'}`, 'uploads');
  if (typeof v !== 'string' || !/^(?:\/|~\/).+/.test(v)) throw new Error('config: paths.upload_dir must be an absolute directory');
  const expanded = expandHome(v);
  return expanded.length > 1 ? expanded.replace(/\/+$/, '') || '/' : expanded;
}

function launchAgents(t: Table): LaunchKind[] | null {
  const v = t.agents;
  if (v === undefined) return null;
  if (Array.isArray(v) && v.every((k) => (LAUNCH_KINDS as readonly unknown[]).includes(k))) return v as LaunchKind[];
  throw new Error('config: launch.agents may only contain "claude", "codex", "agy"');
}

export function loadConfig(path: string = defaultConfigPath()): Config {
  const root = parse(readFileSync(path, 'utf8')) as Table;
  const { origin, rpId } = parseOrigin(str(root, 'public_origin', 'public_origin'));
  const gateway = table(root, 'gateway');
  const herdr = table(root, 'herdr');
  const server = table(root, 'server');
  const paths = table(root, 'paths');
  const launch = table(root, 'launch');
  const runner = table(root, 'usage').runner ?? 'direct';
  if (runner !== 'direct' && runner !== 'systemd-user') {
    throw new Error('config: usage.runner must be "direct" or "systemd-user"');
  }

  return {
    publicOrigin: origin,
    rpId,
    basePath: '/herdr',
    displayName: str(root, 'display_name', 'display_name'),
    gateway: { host: '127.0.0.1', port: port(gateway, 'port', 'gateway.port') },
    herdr: { socket: expandHome(str(herdr, 'socket', 'herdr.socket', '~/.config/herdr/herdr.sock')) },
    server: {
      host: checkedStr(server, 'host', 'server.host', HOST_RE),
      sshPort: port(server, 'ssh_port', 'server.ssh_port'),
      adminUser: checkedStr(server, 'admin_user', 'server.admin_user', ADMIN_USER_RE),
      tunnelUser: checkedStr(server, 'tunnel_user', 'server.tunnel_user', TUNNEL_USER_RE),
      remotePort: port(server, 'remote_port', 'server.remote_port'),
      nginxConf: str(server, 'nginx_conf', 'server.nginx_conf'),
      siteMode: siteMode(server),
      tlsListen: tlsListen(server, origin),
    },
    paths: {
      dataDir: expandHome(str(paths, 'data_dir', 'paths.data_dir', '~/.config/herdr-web')),
      stateDir: expandHome(str(paths, 'state_dir', 'paths.state_dir', '~/.local/state/herdr-web')),
      claudeProjects: expandHome(str(paths, 'claude_projects', 'paths.claude_projects', '~/.claude/projects')),
      codexSessions: expandHome(str(paths, 'codex_sessions', 'paths.codex_sessions', '~/.codex/sessions')),
      agyBrain: expandHome(str(paths, 'agy_brain', 'paths.agy_brain', '~/.gemini/antigravity-cli/brain')),
      imageRoots: imageRoots(paths),
      uploadDir: uploadDir(paths),
    },
    launch: { agents: launchAgents(launch) },
    usage: { runner },
  };
}
