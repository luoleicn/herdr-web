import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIdsOf, depsIdOf, runtimeClosure, runtimeModules } from '../../src/server/machines/build.js';
import { satelliteCommand, sshArgs } from '../../src/server/machines/link.js';
import { NODE_RUNTIME } from '../../src/server/machines/node-runtime.js';
import { RuntimeError, runtimeArchive, runtimeName } from '../../src/server/machines/runtime.js';
import { DETECT, SetupError, setupMachine, type RemoteRun } from '../../src/server/machines/setup.js';
import { runCli, type CliIO } from '../../src/server/cli.js';

/** 把「远程机器」换成本机的一个空家目录：脚本照样由 sh 执行，只是不经过 ssh。calls 记下执行过的命令。 */
function localMachine(home: string): RemoteRun & { calls: string[] } {
  const calls: string[] = [];
  const run: RemoteRun = (command, input) => new Promise((resolve) => {
    calls.push(command);
    const child = spawn('sh', ['-c', command], { cwd: home, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.stdin.on('error', () => {});
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (input === null) child.stdin.end();
    else if (Buffer.isBuffer(input)) child.stdin.end(input);
    else input.pipe(child.stdin);
  });
  return Object.assign(run, { calls });
}

/**
 * 一份最小的「程序」：助手进程用到一个依赖，然后打出标记。version 不同，版本标识就不同；
 * dep 是那个依赖的版本，不同则依赖这一层也不同。broken 为 true 时它启动就报错。
 */
function program(version: string, opts: { dep?: string; broken?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'hw-prog-'));
  mkdirSync(join(root, 'dist/server'), { recursive: true });
  mkdirSync(join(root, 'dist/shared'), { recursive: true });
  const install = (name: string, v = '1.0.0', deps: Record<string, string> = {}) => {
    mkdirSync(join(root, 'node_modules', name), { recursive: true });
    writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: v, main: 'index.js', dependencies: deps }));
    writeFileSync(join(root, 'node_modules', name, 'index.js'), `module.exports = ${JSON.stringify(`${name}@${v}`)};\n`);
  };
  install('some-dep', opts.dep ?? '1.0.0', { 'deep-dep': '1.0.0' });
  install('deep-dep');
  install('@scope/runtime');
  install('build-tool');
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'fake', version, private: true, type: 'module',
    dependencies: { 'some-dep': '*', '@scope/runtime': '1.0.0', 'not-installed': '1.0.0' }, devDependencies: { 'build-tool': '1.0.0' },
  }));
  writeFileSync(join(root, 'dist/server/cli.js'), opts.broken ? "throw new Error('cannot start');\n" : [
    "import dep from 'some-dep';",
    `process.stdout.write('herdr-web-satellite:ready:' + process.argv[1].split('/').at(-4) + ' ' + process.argv[2] + ' ' + dep + ' ${version}\\n');`,
    '',
  ].join('\n'));
  writeFileSync(join(root, 'dist/shared/types.js'), 'export {};\n');
  mkdirSync(join(root, 'dist/server/usage'));
  writeFileSync(join(root, 'dist/server/usage/statusline.js'),
    `process.stdout.write(['statusline ${version}', ...process.argv.slice(2), process.env.HERDR_WEB_USAGE_DIR].join('|') + '\\n');\nprocess.stdin.pipe(process.stdout);\n`);
  return root;
}

/** 假的官方 Node 压缩包：结构和真的一样，里面的 node 转去执行正在跑测试的这个 Node。 */
function fakeRuntime(platform: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'hw-node-'));
  const name = runtimeName(platform);
  mkdirSync(join(dir, name, 'bin'), { recursive: true });
  writeFileSync(join(dir, name, 'bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  chmodSync(join(dir, name, 'bin/node'), 0o755);
  writeFileSync(join(dir, name, 'README.md'), 'not needed on the remote machine\n');
  execFileSync('tar', ['-czf', join(dir, `${name}.tar.gz`), '-C', dir, name]);
  return join(dir, `${name}.tar.gz`);
}

let home: string;
let base: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hw-remote-home-'));
  base = join(home, '.local/share/herdr-web-satellite');
});

const releases = () => readdirSync(join(base, 'releases')).sort();
const layers = () => readdirSync(join(base, 'deps')).sort();

describe('build ids', () => {
  it('change with the program, and the dependency layer only with what is actually installed', () => {
    const one = buildIdsOf(program('1'));
    const two = buildIdsOf(program('2'));
    const bumped = buildIdsOf(program('1', { dep: '1.0.1' }));
    expect(one.build).toMatch(/^[a-f0-9]{16}$/);
    expect(two.build).not.toBe(one.build);
    expect(two.deps).toBe(one.deps);
    // 只有依赖变了：版本标识也要变，不然远程机器会继续用旧的依赖
    expect(bumped.deps).not.toBe(one.deps);
    expect(bumped.build).not.toBe(one.build);
  });

  it('lists runtime dependencies with their own dependencies and leaves build tools out', () => {
    const closure = runtimeClosure(program('1'));
    expect(closure.map((p) => `${p.dir}@${p.version}`)).toEqual(['@scope/runtime@1.0.0', 'deep-dep@1.0.0', 'some-dep@1.0.0']);
    expect(runtimeModules(closure)).toEqual(['node_modules/@scope/runtime', 'node_modules/deep-dep', 'node_modules/some-dep']);
    expect(depsIdOf(closure)).toBe(buildIdsOf(program('7')).deps);
    expect(() => runtimeClosure(mkdtempSync(join(tmpdir(), 'hw-empty-')))).toThrow('node_modules');
  });
});

describe('machine setup', () => {
  it('installs the program and its dependencies in separate layers and resends only what changed', async () => {
    const root = program('1');
    const { build, deps } = buildIdsOf(root);
    const run = localMachine(home);
    const first = await setupMachine(root, run, { node: process.execPath });
    expect(first).toMatchObject({ build, node: process.execPath, nodeVersion: process.version, bundledNode: false, sent: ['deps', 'release'] });
    expect(readFileSync(join(base, 'node'), 'utf8').trim()).toBe(process.execPath);
    expect(statSync(join(base, 'run')).mode & 0o777).toBe(0o700);
    expect(existsSync(join(base, 'releases', build, 'dist/server/cli.js'))).toBe(true);
    expect(existsSync(join(base, 'releases', build, 'dist/shared/types.js'))).toBe(true);
    expect(readlinkSync(join(base, 'releases', build, 'node_modules'))).toBe(`../../deps/${deps}/node_modules`);
    expect(existsSync(join(base, 'deps', deps, 'node_modules/deep-dep/index.js'))).toBe(true);
    expect(existsSync(join(base, 'deps', deps, 'node_modules/build-tool'))).toBe(false);

    // 网关连接时执行的就是这条命令
    const started = await run(satelliteCommand(build), null);
    expect(started).toMatchObject({ code: 0, stdout: `herdr-web-satellite:ready:${build} satellite some-dep@1.0.0 1\n` });

    expect((await setupMachine(root, run, { node: process.execPath })).sent).toEqual([]);
    // 日常更新：程序变了，依赖没变，只传程序
    const next = await setupMachine(program('2'), run, { node: process.execPath });
    expect(next.sent).toEqual(['release']);
    expect(releases()).toEqual([build, next.build].sort());
    expect(layers()).toEqual([deps]);
  });

  it('repairs a damaged install, resends on request, and never leaves half an archive behind', async () => {
    const root = program('1');
    const { build, deps } = buildIdsOf(root);
    const run = localMachine(home);
    await setupMachine(root, run, { node: process.execPath });

    // 程序目录在，却没接上依赖（比如上次装到一半断了）：不能当成装好了
    rmSync(join(base, 'releases', build, 'node_modules'));
    expect((await setupMachine(root, run, { node: process.execPath })).sent).toEqual(['release']);
    expect(readlinkSync(join(base, 'releases', build, 'node_modules'))).toBe(`../../deps/${deps}/node_modules`);

    expect((await setupMachine(root, run, { node: process.execPath, force: true })).sent).toEqual(['deps', 'release']);

    const garbage = await run(`exec .local/share/herdr-web-satellite/run --put-deps ${'c'.repeat(16)}`, Buffer.from('this is not an archive'));
    expect(garbage.code).not.toBe(0);
    expect(layers()).toEqual([deps]);
    expect((await run(satelliteCommand(build), null)).stdout).toContain(`ready:${build}`);
  });

  it('offers a status line command that always uses the newest install and never breaks the user\'s own', async () => {
    const run = localMachine(home);
    const statusline = (args = '') => run(`exec .local/share/herdr-web-satellite/run --statusline${args}`, Buffer.from('{"input":1}'));
    await setupMachine(program('1'), run, { node: process.execPath });
    const usage = join(home, '.local/state/herdr-web-satellite/usage');
    expect((await statusline(' --pipe')).stdout).toBe(`statusline 1|--pipe|${usage}\n{"input":1}`);
    expect(statSync(usage).mode & 0o777).toBe(0o700);
    await new Promise((r) => setTimeout(r, 1100));
    await setupMachine(program('2'), run, { node: process.execPath });
    expect((await statusline()).stdout).toContain('statusline 2|');
    // 助手程序不在了：输入原样交给用户自己的状态栏
    rmSync(join(base, 'releases'), { recursive: true });
    expect(await statusline(' --pipe')).toMatchObject({ code: 0, stdout: '{"input":1}' });
    expect(await statusline()).toMatchObject({ code: 0, stdout: '' });
  });

  it('gives up instead of waiting forever when the remote side stops reading', async () => {
    const root = program('1');
    // 压不小的 2 MiB：管道的缓冲区装不下，没人读的话 tar 会一直卡着
    writeFileSync(join(root, 'node_modules/some-dep/data.bin'), randomBytes(2 * 1024 * 1024));
    const local = localMachine(home);
    const run: RemoteRun = (command, input) => command.includes('--put-deps')
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'tar: write error: No space left on device\n' })
      : local(command, input);
    await expect(setupMachine(root, run, { node: process.execPath }))
      .rejects.toMatchObject({ code: 'transfer_failed', message: 'tar: write error: No space left on device' });
  }, 10_000);

  it('recognises the platform it runs on without writing anything', async () => {
    const run = localMachine(home);
    const out = (await run(`sh -s -- ${'a'.repeat(16)} ${'b'.repeat(16)} v1.2.3 -`, Buffer.from(DETECT))).stdout;
    expect(out).toContain(`platform=${process.platform}-${process.arch}\n`);
    if (process.platform === 'linux' && existsSync('/lib/x86_64-linux-gnu/libc.so.6')) expect(out).toContain('libc=glibc\n');
    expect(out).toContain('release=no\ndeps=no\nruntime=no\n');
    expect(readdirSync(home)).toEqual([]);
  });

  it('finds Node on its own when the config does not say where it is', async () => {
    const result = await setupMachine(program('1'), localMachine(home));
    expect(result.nodeVersion).toMatch(/^v\d+\./);
    expect(result.bundledNode).toBe(false);
    expect(existsSync(result.node)).toBe(true);
    expect(existsSync(join(base, 'runtime', runtimeName('linux-x64')))).toBe(false);
  });

  it('brings its own Node when asked to, and drops it again once the machine has one', async () => {
    const run = localMachine(home);
    const steps: string[] = [];
    let downloads = 0;
    const runtime = async (platform: string) => {
      downloads++;
      return fakeRuntime(platform);
    };
    const root = program('1');
    const first = await setupMachine(root, run, { node: 'bundled', runtime, onStep: (s) => steps.push(s) });
    const platform = `${process.platform}-${process.arch}`;
    const private_ = join(base, 'runtime', runtimeName(platform));
    expect(first).toMatchObject({ node: join(private_, 'bin/node'), nodeVersion: process.version, bundledNode: true, sent: ['runtime', 'deps', 'release'] });
    expect(steps).toEqual(['download', 'runtime', 'deps', 'release']);
    // 压缩包里只取 node 这一个文件
    expect(readdirSync(private_)).toEqual(['bin']);
    expect(readdirSync(join(private_, 'bin'))).toEqual(['node']);
    expect((await run(satelliteCommand(first.build), null)).stdout).toContain(`ready:${first.build}`);

    const again = await setupMachine(root, run, { node: 'bundled', runtime });
    expect(again).toMatchObject({ bundledNode: true, sent: [] });
    expect(downloads).toBe(1);

    const own = await setupMachine(root, run, { node: process.execPath, runtime });
    expect(own).toMatchObject({ node: process.execPath, bundledNode: false, sent: [] });
    expect(readdirSync(join(base, 'runtime'))).toEqual([]);
  });

  it('refuses platforms without an official build, and leaves nothing behind when it cannot get Node', async () => {
    const detected = (lines: string): RemoteRun => async () => ({ code: 0, stdout: `result=ok\n${lines}\nnode=\nrelease=no\ndeps=no\nruntime=no\n`, stderr: '' });
    await expect(setupMachine(program('1'), detected('platform=linux-riscv64\nlibc=glibc')))
      .rejects.toMatchObject({ code: 'unsupported_platform', message: 'linux-riscv64' });
    await expect(setupMachine(program('1'), detected('platform=linux-x64\nlibc=musl')))
      .rejects.toMatchObject({ code: 'unsupported_platform', message: 'linux-x64, musl' });

    const run = localMachine(home);
    const failing = async () => { throw new RuntimeError('download_failed', 'HTTP 503'); };
    await expect(setupMachine(program('1'), run, { node: 'bundled', runtime: failing }))
      .rejects.toMatchObject({ code: 'download_failed', message: 'HTTP 503' });
    const tampered = async () => { throw new RuntimeError('checksum_mismatch'); };
    await expect(setupMachine(program('1'), run, { node: 'bundled', runtime: tampered })).rejects.toMatchObject({ code: 'checksum_mismatch' });
    await expect(setupMachine(program('1'), run, { node: '/nonexistent/node' })).rejects.toMatchObject({ code: 'no_node' });
    expect(existsSync(base)).toBe(false);
  });

  it('tells the gateway when the version it asks for is not installed', async () => {
    const run = localMachine(home);
    await setupMachine(program('1'), run, { node: process.execPath });
    const other = await run(satelliteCommand('0'.repeat(16)), null);
    expect(other).toMatchObject({ code: 3, stdout: 'herdr-web-satellite:missing\n' });
    // 从没装过的机器：没有启动脚本，同样报「没装」
    const fresh = await localMachine(mkdtempSync(join(tmpdir(), 'hw-fresh-home-')))(satelliteCommand('0'.repeat(16)), null);
    expect(fresh).toMatchObject({ code: 0, stdout: 'herdr-web-satellite:missing\n' });
    // 标识和名称只能是规定的字符：别的内容不会被当成路径
    expect((await run('exec .local/share/herdr-web-satellite/run ../../../etc', null)).code).toBe(2);
    expect((await run('exec .local/share/herdr-web-satellite/run --put-deps ../x', null)).code).toBe(2);
    expect((await run('exec .local/share/herdr-web-satellite/run --put-runtime ../x', null)).code).toBe(2);
    expect((await run('exec .local/share/herdr-web-satellite/run --use-runtime ..', null)).code).toBe(2);
  });

  it('keeps the three most recent versions and the dependency layers they use', async () => {
    const run = localMachine(home);
    const installed: Array<{ build: string; deps: string }> = [];
    for (const [version, dep] of [['1', '1.0.0'], ['2', '2.0.0'], ['3', '2.0.0'], ['4', '2.0.0']] as const) {
      const root = program(version, { dep });
      await setupMachine(root, run, { node: process.execPath });
      installed.push(buildIdsOf(root));
      // 按安装时间区分新旧：间隔要超过文件系统时间戳的精度
      await new Promise((r) => setTimeout(r, 1100));
    }
    expect(releases()).toEqual(installed.slice(1).map((i) => i.build).sort());
    // 第一版用的那层依赖没有版本再用，跟着清掉
    expect(layers()).toEqual([installed[1]!.deps]);
  }, 20_000);

  it('reports a machine it cannot reach, a program that was never built, and a helper that cannot start', async () => {
    const down: RemoteRun = async () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host build-box port 22: Connection refused\n' });
    const err = await setupMachine(program('1'), down).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect(err).toMatchObject({ code: 'unreachable', message: 'ssh: connect to host build-box port 22: Connection refused' });
    await expect(setupMachine(mkdtempSync(join(tmpdir(), 'hw-empty-')), localMachine(home))).rejects.toMatchObject({ code: 'not_built' });
    await expect(setupMachine(program('1', { broken: true }), localMachine(home), { node: process.execPath })).rejects.toMatchObject({ code: 'broken' });
  });

  it('never lets an ssh target or a build id be read as an option or a path', () => {
    const command = satelliteCommand('a'.repeat(16));
    const args = sshArgs({ name: 'build-box', ssh: 'build-box' }, command);
    expect(args.slice(-3)).toEqual(['--', 'build-box', command]);
    expect(command).toContain(`exec .local/share/herdr-web-satellite/run ${'a'.repeat(16)};`);
    expect(args).toContain('BatchMode=yes');
    expect(() => satelliteCommand('x; rm -rf ~')).toThrow();
  });
});

describe('node runtime download', () => {
  const content = Buffer.from('pretend this is the official archive');
  const pin = {
    version: 'v99.0.0',
    sha256: { 'linux-x64': createHash('sha256').update(content).digest('hex'), 'linux-arm64': '0'.repeat(64) },
  } as unknown as typeof NODE_RUNTIME;

  it('downloads once, checks the pinned digest and reuses the cached file', async () => {
    const cacheDir = join(mkdtempSync(join(tmpdir(), 'hw-cache-')), 'node');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'node-v98.0.0-linux-x64.tar.gz'), 'an older pin');
    const urls: string[] = [];
    const download = async (url: string, dest: string) => {
      urls.push(url);
      writeFileSync(dest, content);
    };
    const file = await runtimeArchive('linux-x64', { cacheDir, download, pin, mirror: 'https://mirror.example.com/node/' });
    expect(file).toBe(join(cacheDir, 'node-v99.0.0-linux-x64.tar.gz'));
    expect(readFileSync(file).equals(content)).toBe(true);
    expect(urls).toEqual(['https://mirror.example.com/node/v99.0.0/node-v99.0.0-linux-x64.tar.gz']);
    // 换版本后旧的包不留
    expect(readdirSync(cacheDir)).toEqual(['node-v99.0.0-linux-x64.tar.gz']);
    await runtimeArchive('linux-x64', { cacheDir, download, pin });
    expect(urls).toHaveLength(1);
  });

  it('throws away a download that does not match the pinned digest', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'hw-cache-'));
    const download = async (_url: string, dest: string) => writeFileSync(dest, content);
    await expect(runtimeArchive('linux-arm64', { cacheDir, download, pin })).rejects.toMatchObject({ code: 'checksum_mismatch' });
    expect(readdirSync(cacheDir)).toEqual([]);
    // 缓存里的文件坏了也一样：重新下载
    writeFileSync(join(cacheDir, 'node-v99.0.0-linux-x64.tar.gz'), 'corrupted');
    expect(readFileSync(await runtimeArchive('linux-x64', { cacheDir, download, pin })).equals(content)).toBe(true);
  });

  it('lets two installs download the same archive at once and clears abandoned partial files', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'hw-cache-'));
    const stale = join(cacheDir, 'node-v99.0.0-linux-x64.tar.gz.0a0a0a0a0a0a.part');
    writeFileSync(stale, 'left by a download that was killed');
    const longAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(stale, longAgo, longAgo);
    const download = async (_url: string, dest: string) => {
      await new Promise((r) => setTimeout(r, 30));
      writeFileSync(dest, content);
    };
    const both = await Promise.all([
      runtimeArchive('linux-x64', { cacheDir, download, pin }), runtimeArchive('linux-x64', { cacheDir, download, pin }),
    ]);
    expect(both[0]).toBe(both[1]);
    expect(readFileSync(both[0]).equals(content)).toBe(true);
    expect(readdirSync(cacheDir)).toEqual(['node-v99.0.0-linux-x64.tar.gz']);
  });

  it('reports a download that failed and leaves no partial file', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'hw-cache-'));
    const download = async (_url: string, dest: string) => {
      writeFileSync(dest, 'half');
      throw new Error('HTTP 503');
    };
    await expect(runtimeArchive('linux-x64', { cacheDir, download, pin })).rejects.toMatchObject({ code: 'download_failed', message: 'HTTP 503' });
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it('pins a real release for every supported platform', () => {
    expect(NODE_RUNTIME.version).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(Number(NODE_RUNTIME.version.slice(1).split('.')[0])).toBeGreaterThanOrEqual(22);
    expect(Object.keys(NODE_RUNTIME.sha256).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
    for (const digest of Object.values(NODE_RUNTIME.sha256)) expect(digest).toMatch(/^[a-f0-9]{64}$/);
  });
});

function memIO(): CliIO & { out: string; err: string } {
  const io = { out: '', err: '', stdout(s: string) { io.out += s; }, stderr(s: string) { io.err += s; }, env: process.env };
  return io;
}

describe('machine commands', () => {
  const example = readFileSync(new URL('../../config.example.toml', import.meta.url), 'utf8');
  let savedHome: string | undefined;
  /** 命令行装的是网关正在用的那一版：这里造一个已经部署过的家目录。 */
  function deployed(extraConfig: string) {
    const fake = mkdtempSync(join(tmpdir(), 'hw-cli-home-'));
    mkdirSync(join(fake, '.local/share/herdr-web'), { recursive: true });
    symlinkSync(program('1'), join(fake, '.local/share/herdr-web/current'));
    const file = join(fake, 'config.toml');
    writeFileSync(file, `${example}\n${extraConfig}`);
    process.env.HOME = fake;
    process.env.HERDR_WEB_CONFIG = file;
  }
  beforeEach(() => { savedHome = process.env.HOME; });
  afterEach(() => {
    process.env.HOME = savedHome;
    delete process.env.HERDR_WEB_CONFIG;
  });

  it('explains what to do when no machine is configured', async () => {
    deployed('');
    const setup = memIO();
    expect(await runCli(['machine-setup'], setup)).toBe(1);
    expect(setup.err).toContain('[[machines]]');
    const check = memIO();
    expect(await runCli(['machines'], check)).toBe(0);
    expect(check.out).toContain('没有配置远程机器');
  });

  it('rejects a machine name that is not in the config', async () => {
    deployed('[[machines]]\nname = "build-box"\n');
    const io = memIO();
    expect(await runCli(['machine-setup', 'other-box'], io)).toBe(1);
    expect(io.err).toContain('other-box');
  });

  it('sets up each machine, says what it is doing, and fails when one could not be set up', async () => {
    deployed('[[machines]]\nname = "build-box"\nnode = "bundled"\n[[machines]]\nname = "gpu-box"\nssh = "me@gpu-box"\n[[machines]]\nname = "old-box"\n');
    const io = memIO();
    const code = await runCli(['machine-setup'], io, {
      remote: (m) => m.name === 'build-box' ? localMachine(home)
        : m.name === 'gpu-box' ? async () => ({ code: 255, stdout: '', stderr: 'Permission denied (publickey).\n' })
          : async () => ({ code: 0, stdout: 'result=ok\nplatform=linux-ppc64le\nlibc=glibc\nnode=\n', stderr: '' }),
      runtime: async (platform) => fakeRuntime(platform),
    });
    expect(code).toBe(1);
    expect(io.out).toContain(`build-box: 正在下载 Node ${NODE_RUNTIME.version}`);
    expect(io.out).toContain(`build-box: ok（已更新，自带的 Node ${process.version}）`);
    expect(io.out).toContain('gpu-box: 连不上，请确认 ssh me@gpu-box 不用输密码就能登录（Permission denied (publickey).）');
    expect(io.out).toContain('old-box: 那台机器上没有 Node 22.13 或更新的版本，这个平台也没有可以自动配的官方构建');
    expect(existsSync(join(base, 'run'))).toBe(true);
  });
});
