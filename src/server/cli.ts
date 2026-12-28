#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { defaultConfigPath, loadConfig, type Config, type MachineConfig } from './config.js';
import type { MachineState } from '../shared/machines.js';
import { buildIdsOf } from './machines/build.js';
import { NODE_RUNTIME } from './machines/node-runtime.js';
import { MachineFleet } from './machines/fleet.js';
import { SetupError, setupMachine, sshRun, type RemoteRun, type SetupOptions } from './machines/setup.js';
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
  /** 在远程机器上执行命令的方式；测试里换成本机的 shell。 */
  remote(machine: MachineConfig): RemoteRun;
  /** 取官方 Node 压缩包的方式；测试里换掉，不联网。 */
  runtime: NonNullable<SetupOptions['runtime']>;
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
  machines                    检查配置的远程机器：能否连上、助手程序装好没有、那边的 herdr 是否在运行
  machine-setup [--force] [名称...]
                              把助手程序装到远程机器上（不写名称就是全部），那边没有 Node 时一并配好；
                              deploy 上线后会自动更新它们。--force 把依赖和程序重传一遍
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

/** 网关实际运行的那份程序：部署过就是 current 指向的版本，否则是当前目录的构建产物。 */
function gatewayRoot(): string {
  const current = join(releaseBase(), 'current');
  return existsSync(current) ? realpathSync(current) : root;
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

async function cmdDeploy(args: string[], io: CliIO, deps: Partial<CliDeps>): Promise<number> {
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
  // 远程机器上的助手程序要和网关是同一版；更新不了只提醒，不算部署失败
  if (c.machines.length) await setupMachines(c.machines, io, deps);
  return 0;
}

const SETUP_ERRORS: Record<SetupError['code'], (m: MachineConfig) => string> = {
  unreachable: (m) => `连不上，请确认 ssh ${m.ssh} 不用输密码就能登录`,
  no_node: (m) => `配置里指定的 Node（${m.node}）不存在，或者版本低于 22.13`,
  unsupported_platform: () => '那台机器上没有 Node 22.13 或更新的版本，这个平台也没有可以自动配的官方构建。请在那边装好 Node，再在配置里用 node = "/路径/node" 指明位置',
  download_failed: () => `没能下载 Node ${NODE_RUNTIME.version}。nodejs.org 不通时，可以把环境变量 HERDR_WEB_NODE_MIRROR 设成镜像地址再试`,
  checksum_mismatch: () => '下载到的 Node 和官方摘要对不上，已经丢弃。换一个下载地址再试',
  transfer_failed: () => '没能传过去',
  not_built: () => '还没有构建，请先运行 npm run build',
  broken: () => '装好了但助手程序启动不了',
};

const SETUP_STEPS = {
  download: `正在下载 Node ${NODE_RUNTIME.version}（约 60 MB，只在第一次）…`,
  runtime: '正在把 Node 传过去…',
  deps: '正在传依赖…',
  release: '正在传程序…',
};

/** 把网关正在用的这一版程序装到各台远程机器上。返回是否全部成功。 */
async function setupMachines(machines: MachineConfig[], io: CliIO, deps: Partial<CliDeps>, force = false): Promise<boolean> {
  const from = gatewayRoot();
  let allOk = true;
  for (const m of machines) {
    try {
      const r = await setupMachine(from, (deps.remote ?? sshRun)(m), {
        node: m.node, force, runtime: deps.runtime, onStep: (step) => io.stdout(`${m.name}: ${SETUP_STEPS[step]}\n`),
      });
      const node = `${r.bundledNode ? '自带的 ' : ''}Node ${r.nodeVersion}`;
      io.stdout(`${m.name}: ok（${r.sent.length ? '已更新' : '已是这一版'}，${node}）\n`);
    } catch (err) {
      if (!(err instanceof SetupError)) throw err;
      allOk = false;
      io.stdout(`${m.name}: ${SETUP_ERRORS[err.code](m)}${err.message ? `（${err.message}）` : ''}\n`);
    }
  }
  return allOk;
}

async function cmdMachineSetup(args: string[], io: CliIO, deps: Partial<CliDeps>): Promise<number> {
  const c = loadConfig();
  if (!c.machines.length) {
    io.stderr('配置里还没有远程机器。在 config.toml 里加上 [[machines]]，写法见 config.example.toml\n');
    return 1;
  }
  const force = args.includes('--force');
  const names = args.filter((a) => a !== '--force');
  const unknown = names.filter((name) => !c.machines.some((m) => m.name === name));
  if (unknown.length) {
    io.stderr(`配置里没有这台机器：${unknown.join('、')}\n`);
    return 1;
  }
  const chosen = names.length ? c.machines.filter((m) => names.includes(m.name)) : c.machines;
  return await setupMachines(chosen, io, deps, force) ? 0 : 1;
}

const MACHINE_WAIT_MS = 20_000;
const MACHINE_PROBLEMS: Record<Exclude<MachineState, 'ok'>, string> = {
  connecting: '连接超时',
  unreachable: '连不上',
  outdated: '助手程序没有装，或者不是网关这一版',
  herdr_unavailable: '那台机器上的 herdr 没有运行',
  herdr_incompatible: '那台机器上的 herdr 版本不兼容',
};

async function cmdMachines(io: CliIO): Promise<number> {
  const c = loadConfig();
  if (!c.machines.length) {
    io.stdout('没有配置远程机器\n');
    return 0;
  }
  const from = gatewayRoot();
  const fleet = new MachineFleet({ machines: c.machines, build: buildIdsOf(from).build });
  try {
    const list = () => fleet.merge(Promise.resolve({ herdr: 'ok' as const, displayName: '', groups: [] }));
    let snapshot = await list();
    for (const deadline = Date.now() + MACHINE_WAIT_MS; Date.now() < deadline && snapshot.machines!.some((m) => m.state === 'connecting');) {
      await delay(300);
      snapshot = await list();
    }
    let allOk = true;
    for (const m of snapshot.machines!) {
      if (m.state === 'ok') {
        const count = snapshot.groups.filter((g) => g.machine === m.name).reduce((n, g) => n + g.agents.length, 0);
        io.stdout(`${m.name}: ok (${count} agents)\n`);
        continue;
      }
      allOk = false;
      const hint = m.state === 'outdated' ? `，请运行 herdr-web machine-setup ${m.name}` : '';
      const detail = m.state === 'unreachable' ? fleet.diagnostics(m.name).trim().split('\n').at(-1) : '';
      io.stdout(`${m.name}: ${MACHINE_PROBLEMS[m.state]}${hint}${detail ? `（${detail}）` : ''}\n`);
    }
    return allOk ? 0 : 1;
  } finally {
    fleet.close();
  }
}

/** 远程机器上的助手进程。由网关经 ssh 启动：标准输入输出是和网关之间的连接，断开就退出。 */
async function cmdSatellite(): Promise<number> {
  process.on('unhandledRejection', (e) => errorLog.report('unhandledRejection', e));
  const [{ startSatellite }, { loadSatelliteConfig }] = await Promise.all([import('./machines/satellite.js'), import('./config.js')]);
  const satellite = await startSatellite(loadSatelliteConfig(), { input: process.stdin, output: process.stdout });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void satellite.close());
  await satellite.closed;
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
        return await cmdDeploy(args, io, deps);
      case 'machines':
        if (args.length) {
          io.stderr(USAGE);
          return 2;
        }
        return await cmdMachines(io);
      case 'machine-setup':
        return await cmdMachineSetup(args, io, deps);
      case 'satellite':
        return await cmdSatellite();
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
    // 助手进程在连接断开后立即退出，不等残留的定时器
    if (code !== 0 || process.argv[2] === 'satellite') process.exit(code);
  });
}
