import type { Config } from '../config.js';

function sshFile(path: string): string {
  // These ssh_config directives perform their own token expansion after systemd.
  const literal = path.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `"${literal}"`;
}

/** SSH 反向隧道参数：只在服务器回环地址上监听，把流量转回工作站网关。 */
export function buildTunnelArgs(c: Config, p: { keyPath: string; knownHostsPath: string }): string[] {
  return [
    '-N', '-T',
    '-o', `IdentityFile=${sshFile(p.keyPath)}`,
    '-p', String(c.server.sshPort),
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${sshFile(p.knownHostsPath)}`,
    '-R', `127.0.0.1:${c.server.remotePort}:127.0.0.1:${c.gateway.port}`,
    '--',
    `${c.server.tunnelUser}@${c.server.host}`,
  ];
}
