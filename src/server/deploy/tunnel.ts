import type { Config } from '../config.js';

/** SSH 反向隧道参数：只在服务器回环地址上监听，把流量转回工作站网关。 */
export function buildTunnelArgs(c: Config, p: { keyPath: string; knownHostsPath: string }): string[] {
  return [
    '-N', '-T',
    '-i', p.keyPath,
    '-p', String(c.server.sshPort),
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${p.knownHostsPath}`,
    '-R', `127.0.0.1:${c.server.remotePort}:127.0.0.1:${c.gateway.port}`,
    `${c.server.tunnelUser}@${c.server.host}`,
  ];
}
