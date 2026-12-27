#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { defaultConfigPath, loadConfig, type Config } from './config.js';
import { renderNginxLocations, renderServerSetup, renderUnits, readOfflineHtml } from './deploy/render.js';
import { proxyDiagnostics } from './deploy/diagnose.js';
import { buildRelease, deployRelease, rollbackRelease, type ReleaseHost } from './deploy/release.js';
import { HerdrClient } from './herdr/client.js';
import { checkCodexTitles } from './herdr/codex-title.js';
import { captureDialog } from './dialog-capture.js';
import { AuditLog } from './audit.js';
import { errorLog } from './errlog.js';
import { DeviceStore } from './auth/devices.js';
import { EnrollCodes } from './auth/enroll.js';
import { SessionStore } from './auth/sessions.js';

export interface CliIO {
  stdout(s: string): void;
  stderr(s: string): void;
  env: NodeJS.ProcessEnv;
}

export interface StatusProbes {
  herdr(): Promise<string>;
  gateway(): Promise<string>;
  tunnel(): Promise<string>;
  public(): Promise<string>;
}

export interface CliDeps {
  probes: StatusProbes;
}

const root = resolve(import.meta.dirname, '../..');

const USAGE = `用法: herdr-web <命令>
  serve                       运行网关
  init                        生成本地配置和隧道密钥（不会覆盖已有文件）
  server-setup --print        打印服务器配置脚本
  server-setup --apply        通过 SSH 在服务器上执行配置脚本
  install-services            安装并启动 systemd 用户服务（网关 + 隧道）
  deploy                      把已提交的代码构建成新版本并上线，起不来时自动恢复
  deploy --rollback           换回上一个版本
  status [--proxy]            检查 herdr / 网关 / 隧道 / 公网访问，--proxy 另经 SSH 检查转发与 nginx
  codex-title-status  检查 Codex 窗格的标题里是否带线程 ID
  capture-dialog <窗格> [--out <目录>]
                              把窗格当前的确认框存下来做契约测试（默认存到 private/dialog-captures）
  enroll                      生成手机绑定码（10 分钟有效）
  devices                     列出已绑定的设备
  revoke <名称或id>           吊销设备并让它的所有会话失效
`;

const releaseBase = () => join(homedir(), '.local/share/herdr-web');
const unitPath = () => join(homedir(), '.config/systemd/user/herdr-web.service');

/** 部署过就从 current 启动；没有部署过时用当前目录的构建产物。 */
function gatewayCli(): string {
  const current = join(releaseBase(), 'current');
  return join(existsSync(current) ? current : root, 'dist/server/cli.js');
}

function keyPaths(c: Config) {
  return {
    keyPath: join(c.paths.dataDir, 'tunnel_ed25519'),
    pubPath: join(c.paths.dataDir, 'tunnel_ed25519.pub'),
    knownHostsPath: join(c.paths.dataDir, 'known_hosts'),
  };
}

function cmdInit(io: CliIO): number {
  const configPath = defaultConfigPath();
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (existsSync(configPath)) {
    io.stdout(`配置已存在，未覆盖：${configPath}\n`);
  } else {
    copyFileSync(join(root, 'config.example.toml'), configPath);
    chmodSync(configPath, 0o600);
    io.stdout(`已生成配置：${configPath}（请填入真实值）\n`);
  }
  const key = join(dir, 'tunnel_ed25519');
  if (existsSync(key)) {
    io.stdout(`隧道密钥已存在，未覆盖：${key}\n`);
  } else {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'herdr-web-tunnel', '-f', key]);
    chmodSync(key, 0o600);
    io.stdout(`已生成隧道密钥：${key}\n`);
  }
  return 0;
}

function renderSetup(c: Config): string {
  const pub = readFileSync(keyPaths(c).pubPath, 'utf8');
  return renderServerSetup(c, {
    tunnelPublicKey: pub,
    nginxLocations: renderNginxLocations(c),
    offlineHtml: readOfflineHtml(),
  });
}

function runStreaming(cmd: string, args: string[], input: string, io: CliIO): Promise<number> {
  return new Promise((resolveCode) => {
    let settled = false;
    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      resolveCode(code);
    };
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => io.stdout(String(d)));
    child.stderr.on('data', (d) => io.stderr(String(d)));
    child.stdin.on('error', () => { /* ssh 早退时忽略 EPIPE */ });
    child.on('error', (err) => {
      io.stderr(`错误：${err.message}\n`);
      settle(1);
    });
    child.on('close', (code) => settle(code ?? 1));
    child.stdin.end(input);
  });
}

async function cmdServerSetup(args: string[], io: CliIO): Promise<number> {
  const c = loadConfig();
  const script = renderSetup(c);
  if (args.includes('--print')) {
    io.stdout(script);
    return 0;
  }
  if (args.includes('--apply')) {
    const target = `${c.server.adminUser}@${c.server.host}`;
    return runStreaming('ssh', ['-p', String(c.server.sshPort), '--', target, 'bash -s'], script, io);
  }
  io.stderr(USAGE);
  return 2;
}

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8' });
}

function cmdInstallServices(io: CliIO): number {
  const c = loadConfig();
  const { keyPath, knownHostsPath } = keyPaths(c);
  const hostKey = c.server.sshPort === 22 ? c.server.host : `[${c.server.host}]:${c.server.sshPort}`;
  let known: string;
  try {
    known = sh('ssh-keygen', ['-F', hostKey, '-f', join(homedir(), '.ssh/known_hosts')]);
  } catch {
    io.stderr(`~/.ssh/known_hosts 中没有 ${hostKey}；请先手动 ssh 登录一次该服务器再重试\n`);
    return 1;
  }
  const lines = known.split('\n').filter((l) => l && !l.startsWith('#'));

  const sshPath = sh('sh', ['-c', 'command -v ssh']).trim();
  const units = renderUnits(c, {
    nodePath: process.execPath,
    cliPath: gatewayCli(),
    sshPath,
    keyPath,
    knownHostsPath,
  });
  try {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error('systemd user services require a Unix user');
    if (sh('loginctl', ['show-user', String(uid), '--property=Linger', '--value']).trim() !== 'yes') {
      sh('loginctl', ['enable-linger', String(uid)]);
    }
  } catch {
    io.stderr('未能启用开机自启，请让管理员为当前工作站用户运行 loginctl enable-linger，再重试安装。\n');
    return 1;
  }
  writeFileSync(knownHostsPath, lines.join('\n') + '\n', { mode: 0o600 });
  const unitDir = join(homedir(), '.config/systemd/user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, 'herdr-web.service'), units.gateway);
  writeFileSync(join(unitDir, 'herdr-web-tunnel.service'), units.tunnel);
  sh('systemctl', ['--user', 'daemon-reload']);
  sh('systemctl', ['--user', 'enable', '--now', 'herdr-web.service', 'herdr-web-tunnel.service']);
  io.stdout(`已安装并启动 herdr-web.service 与 herdr-web-tunnel.service（${unitDir}）\n`);
  return 0;
}

const STEP_OUTPUT_CHARS = 8000;

/** 平时不显示构建输出，失败时给出最后一段。 */
function runStep(cmd: string, args: string[], cwd: string): Promise<void> {
  // 用运行网关的同一个 Node；NODE_ENV=production 会让 npm 跳过构建工具
  const { NODE_ENV: _, ...inherited } = process.env;
  const env = { ...inherited, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` };
  return new Promise((done, fail) => {
    let output = '';
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (d: Buffer) => { output = (output + String(d)).slice(-STEP_OUTPUT_CHARS); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', fail);
    child.on('close', (code) => {
      if (code === 0) done();
      else fail(new Error(`${cmd === process.execPath ? 'node' : cmd} ${args[0]} 失败（${code}）\n${output.trim()}`));
    });
  });
}

const HEALTH_WAIT_MS = 20_000;

function releaseHost(c: Config, installed: boolean): ReleaseHost {
  return {
    build: (dir) => buildRelease(root, dir, runStep),
    pointService: () => {
      if (!installed) return () => {};
      const before = readFileSync(unitPath(), 'utf8');
      const { keyPath, knownHostsPath } = keyPaths(c);
      const { gateway } = renderUnits(c, { nodePath: process.execPath, cliPath: gatewayCli(), sshPath: 'ssh', keyPath, knownHostsPath });
      const write = (unit: string) => {
        writeFileSync(unitPath(), unit);
        sh('systemctl', ['--user', 'daemon-reload']);
      };
      if (gateway === before) return () => {};
      write(gateway);
      return () => write(before);
    },
    restart: () => { if (installed) sh('systemctl', ['--user', 'restart', 'herdr-web.service']); },
    healthy: async () => {
      if (!installed) return true;
      const url = `http://127.0.0.1:${c.gateway.port}${c.basePath}/healthz`;
      for (const deadline = Date.now() + HEALTH_WAIT_MS; Date.now() < deadline;) {
        if (await httpProbe(url) === 'ok') return true;
        await delay(500);
      }
      return false;
    },
  };
}

async function cmdDeploy(args: string[], io: CliIO): Promise<number> {
  const rollback = args[0] === '--rollback';
  if (args.length > (rollback ? 1 : 0)) {
    io.stderr(USAGE);
    return 2;
  }
  const c = loadConfig();
  const installed = existsSync(unitPath());
  const host = releaseHost(c, installed);
  if (rollback) {
    io.stdout(`已换回版本 ${await rollbackRelease(releaseBase(), host)}\n`);
    return 0;
  }
  if (!existsSync(join(root, '.git'))) throw new Error('请在 herdr-web 的源码仓库里部署');
  const commit = sh('git', ['-C', root, 'rev-parse', '--short', 'HEAD']).trim();
  if (sh('git', ['-C', root, 'status', '--porcelain']).trim()) io.stdout('提醒：未提交的改动不会上线\n');
  const id = `${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}-${commit}`;
  io.stdout(`正在构建 ${commit} …\n`);
  await deployRelease(releaseBase(), id, host);
  io.stdout(installed ? `已上线版本 ${id}\n` : `已准备好版本 ${id}，请运行 install-services 安装服务\n`);
  return 0;
}

async function httpProbe(url: string): Promise<string> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
    if (!r.ok) {
      const upstream = r.headers.get('x-herdr-upstream-status');
      return 'HTTP ' + r.status + (upstream === '502' || upstream === '504' ? ' (upstream ' + upstream + ')' : '');
    }
    const j = (await r.json().catch(() => null)) as { ok?: boolean } | null;
    return j?.ok ? 'ok' : 'unexpected response';
  } catch (e) {
    return `error: ${(e as Error).message}`;
  }
}

function defaultProbes(c: Config): StatusProbes {
  return {
    herdr: async () => {
      try {
        const r = await new HerdrClient({ socketPath: c.herdr.socket, timeoutMs: 3000 }).request<{
          snapshot: { version: string; protocol: number };
        }>('session.snapshot', {});
        return `ok (herdr ${r.snapshot.version}, protocol ${r.snapshot.protocol})`;
      } catch (e) {
        return `error: ${(e as Error).message}`;
      }
    },
    gateway: () => httpProbe(`http://127.0.0.1:${c.gateway.port}${c.basePath}/healthz`),
    tunnel: async () => {
      try {
        return sh('systemctl', ['--user', 'is-active', 'herdr-web-tunnel.service']).trim() === 'active'
          ? 'ok'
          : 'inactive';
      } catch {
        return 'inactive';
      }
    },
    public: () => httpProbe(`${c.publicOrigin}${c.basePath}/healthz`),
  };
}

async function cmdStatus(io: CliIO, deps: Partial<CliDeps>, proxy: boolean): Promise<number> {
  const c = loadConfig();
  const probes = deps.probes ?? defaultProbes(c);
  let allOk = true;
  for (const name of ['herdr', 'gateway', 'tunnel', 'public'] as const) {
    const r = await probes[name]();
    if (!r.startsWith('ok')) allOk = false;
    io.stdout(`${name}: ${r}\n`);
  }
  if (proxy) {
    for (const [name, result] of Object.entries(proxyDiagnostics(c))) {
      if (result !== 'ok') allOk = false;
      io.stdout(name + ': ' + result + '\n');
    }
  }
  return allOk ? 0 : 1;
}

async function cmdCodexTitleStatus(args: string[], io: CliIO): Promise<number> {
  if (args.length) { io.stderr(USAGE); return 2; }
  const herdr = new HerdrClient({ socketPath: loadConfig().herdr.socket, timeoutMs: 3000 });
  try {
    return await checkCodexTitles(herdr, (line) => io.stdout(line));
  } catch {
    io.stderr('检查未完成，请确认本机 Herdr 可访问并在终端中重试。\n');
    return 1;
  }
}

async function cmdCaptureDialog(args: string[], io: CliIO): Promise<number> {
  const [paneId, flag, out, ...rest] = args;
  if (!paneId || paneId.startsWith('-') || (flag !== undefined && (flag !== '--out' || !out)) || rest.length) {
    io.stderr(USAGE);
    return 2;
  }
  const herdr = new HerdrClient({ socketPath: loadConfig().herdr.socket, timeoutMs: 3000 });
  return captureDialog(herdr, paneId, resolve(out ?? join(root, 'private', 'dialog-captures')), (line) => io.stdout(line));
}

function cmdEnroll(io: CliIO): number {
  const c = loadConfig();
  const code = new EnrollCodes(join(c.paths.dataDir, 'enroll.json')).issue(Date.now());
  io.stdout(`绑定码：${code}（10 分钟内有效）\n在手机上打开 ${c.publicOrigin}${c.basePath}/#/enroll\n`);
  return 0;
}

function cmdDevices(io: CliIO): number {
  const c = loadConfig();
  const list = new DeviceStore(join(c.paths.dataDir, 'devices.json')).list();
  if (list.length === 0) io.stdout('还没有绑定任何设备\n');
  for (const d of list) {
    io.stdout(`${d.name}  ${new Date(d.createdAt).toLocaleString('zh-CN')}  ${d.id}\n`);
  }
  return 0;
}

function cmdRevoke(args: string[], io: CliIO): number {
  const c = loadConfig();
  const target = args[0];
  if (!target) {
    io.stderr(USAGE);
    return 2;
  }
  const store = new DeviceStore(join(c.paths.dataDir, 'devices.json'));
  const found = store.resolve(target);
  if ('error' in found) {
    io.stderr(
      found.error === 'ambiguous'
        ? `「${target}」不唯一，请用 herdr-web devices 里的完整 id\n`
        : `找不到设备：${target}\n`,
    );
    return 1;
  }
  const removed = store.remove(found.device.id);
  if (!removed) {
    io.stderr(`找不到设备：${target}\n`);
    return 1;
  }
  new SessionStore(join(c.paths.dataDir, 'sessions.json')).revokeDevice(removed.id);
  new AuditLog(join(c.paths.stateDir, 'audit.log')).write({ deviceId: removed.id, action: 'revoke' });
  io.stdout(`已吊销：${removed.name}\n`);
  return 0;
}

const SHUTDOWN_TIMEOUT_MS = 5000;

async function cmdServe(io: CliIO): Promise<number> {
  // 兜底：任何漏网的异步异常经脱敏限流日志记录，不让网关进程退出（所有手机会被一起断开）
  process.on('unhandledRejection', (e) => errorLog.report('unhandledRejection', e));
  const { startServer } = await import('./main.js');
  const c = loadConfig();
  const app = await startServer(c);
  io.stdout(`herdr-web 网关已启动：http://${c.gateway.host}:${c.gateway.port}${c.basePath}/\n`);
  return new Promise<number>((resolveCode) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      const timer = setTimeout(() => resolveCode(0), SHUTDOWN_TIMEOUT_MS);
      timer.unref();
      void app.close().catch((e) => errorLog.report('shutdown', e)).finally(() => {
        clearTimeout(timer);
        resolveCode(0);
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  });
}

export async function runCli(argv: string[], io: CliIO, deps: Partial<CliDeps> = {}): Promise<number> {
  const [cmd, ...args] = argv;
  try {
    switch (cmd) {
      case 'init':
        return cmdInit(io);
      case 'server-setup':
        return await cmdServerSetup(args, io);
      case 'install-services':
        return cmdInstallServices(io);
      case 'deploy':
        return await cmdDeploy(args, io);
      case 'status':
        if (args.length && (args.length !== 1 || args[0] !== '--proxy')) {
          io.stderr(USAGE);
          return 2;
        }
        return await cmdStatus(io, deps, args[0] === '--proxy');
      case 'codex-title-status':
        return await cmdCodexTitleStatus(args, io);
      case 'capture-dialog':
        return await cmdCaptureDialog(args, io);
      case 'serve':
        return await cmdServe(io);
      case 'enroll':
        return cmdEnroll(io);
      case 'devices':
        return cmdDevices(io);
      case 'revoke':
        return cmdRevoke(args, io);
      default:
        io.stderr(USAGE);
        return 2;
    }
  } catch (e) {
    io.stderr(`错误：${(e as Error).message}\n`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  const io: CliIO = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    env: process.env,
  };
  runCli(process.argv.slice(2), io).then((code) => {
    if (code !== 0) process.exit(code);
  });
}
