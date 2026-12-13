import { execFileSync } from 'node:child_process';
import type { Config } from '../config.js';

const PROBES = ['forward', 'nginx_config', 'nginx_tls'] as const;
type Results = Record<typeof PROBES[number], string>;

// 仅从已解析的主机名和端口构造远端请求。两个探测都保留正确的 Host，TLS 还保留 SNI 和证书验证。
export function proxyScript(c: Config): string {
  const origin = new URL(c.publicOrigin);
  if (origin.protocol !== 'https:' || !/^[A-Za-z0-9.-]+$/.test(origin.hostname)) throw new Error('unsupported origin');
  const [address, port] = c.server.tlsListen.includes(':') ? c.server.tlsListen.split(':') : ['127.0.0.1', c.server.tlsListen];
  const listen = address === '0.0.0.0' ? '127.0.0.1' : address;
  const mapping = [origin.hostname, origin.port || '443', listen, port].join(':');
  const endpoint = c.basePath + '/healthz';
  return [
    'set -o pipefail',
    'PATH="/usr/local/sbin:/usr/sbin:/sbin:$PATH"',
    'probe() {',
    '  local name=$1 reply rc',
    '  shift',
    '  reply=$(curl -q -s --noproxy "*" --connect-timeout 2 --max-time 5 --max-filesize 1024 -w "%{http_code}" "$@" | awk \'{ if (NR > 1) { n++; s = s "\\n" } n += length($0); s = s $0; if (length(s) > 64) s = substr(s, length(s) - 63) } END { printf "%d:%s", n, s }\')',
    '  rc=$?',
    '  case "$rc" in',
    '    0|63) case "$reply" in',
    '      \'14:{"ok":true}200\') echo "$name=ok" ;;',
    '      *200) echo "$name=unexpected" ;;',
    '      *[1-5][0-9][0-9]) echo "$name=http-${reply: -3}" ;;',
    '      *) echo "$name=unexpected" ;;',
    '    esac ;;',
    '    7) echo "$name=connect-failed" ;;',
    '    28) echo "$name=timeout" ;;',
    '    35|60) echo "$name=tls-failed" ;;',
    '    *) echo "$name=unavailable" ;;',
    '  esac',
    '}',
    'probe forward -H "Host: ' + origin.host + '" "http://127.0.0.1:' + c.server.remotePort + endpoint + '"',
    'if nginx -t >/dev/null 2>&1; then echo nginx_config=ok; else echo nginx_config=failed; fi',
    'probe nginx_tls --connect-to "' + mapping + '" "' + origin.origin + endpoint + '"',
    '',
  ].join('\n');
}

/** 按需经已有管理员 SSH 运行只读探测，原始输出和远端配置不出现在诊断报告里。 */
export function proxyDiagnostics(c: Config): Results {
  const results: Results = { forward: 'unavailable', nginx_config: 'unavailable', nginx_tls: 'unavailable' };
  try {
    const report = execFileSync('ssh', [
      '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
      '-o', 'ConnectTimeout=5', '-p', String(c.server.sshPort), '--',
      c.server.adminUser + '@' + c.server.host, 'bash -s',
    ], { input: proxyScript(c), encoding: 'utf8', stdio: 'pipe', timeout: 20_000, maxBuffer: 4096 });
    for (const name of PROBES) {
      const value = report.split('\n').find((line) => line.startsWith(name + '='))?.slice(name.length + 1);
      if (value && /^(ok|unexpected|failed|connect-failed|timeout|tls-failed|http-\d{3})$/.test(value)) results[name] = value;
    }
  } catch {
    for (const name of PROBES) results[name] = 'ssh-failed';
  }
  return results;
}
