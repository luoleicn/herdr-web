import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';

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
  };
  paths: { dataDir: string; stateDir: string; claudeProjects: string; codexSessions: string };
  debug: { wsEcho: boolean };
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
  return { origin: url.origin, rpId: url.hostname };
}

export function loadConfig(path: string = defaultConfigPath()): Config {
  const root = parse(readFileSync(path, 'utf8')) as Table;
  const { origin, rpId } = parseOrigin(str(root, 'public_origin', 'public_origin'));
  const gateway = table(root, 'gateway');
  const herdr = table(root, 'herdr');
  const server = table(root, 'server');
  const paths = table(root, 'paths');
  const debug = table(root, 'debug');

  return {
    publicOrigin: origin,
    rpId,
    basePath: '/herdr',
    displayName: str(root, 'display_name', 'display_name'),
    gateway: { host: '127.0.0.1', port: port(gateway, 'port', 'gateway.port') },
    herdr: { socket: expandHome(str(herdr, 'socket', 'herdr.socket', '~/.config/herdr/herdr.sock')) },
    server: {
      host: str(server, 'host', 'server.host'),
      sshPort: port(server, 'ssh_port', 'server.ssh_port'),
      adminUser: str(server, 'admin_user', 'server.admin_user'),
      tunnelUser: str(server, 'tunnel_user', 'server.tunnel_user'),
      remotePort: port(server, 'remote_port', 'server.remote_port'),
      nginxConf: str(server, 'nginx_conf', 'server.nginx_conf'),
    },
    paths: {
      dataDir: expandHome(str(paths, 'data_dir', 'paths.data_dir', '~/.config/herdr-web')),
      stateDir: expandHome(str(paths, 'state_dir', 'paths.state_dir', '~/.local/state/herdr-web')),
      claudeProjects: expandHome(str(paths, 'claude_projects', 'paths.claude_projects', '~/.claude/projects')),
      codexSessions: expandHome(str(paths, 'codex_sessions', 'paths.codex_sessions', '~/.codex/sessions')),
    },
    debug: { wsEcho: debug.ws_echo === true },
  };
}
