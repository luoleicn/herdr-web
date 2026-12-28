// 把助手程序装到远程机器上，用户不用在那边手动装任何东西。
// 远程目录分三层，各自按内容标识存放，没变的不重传：
//   runtime/<node 版本和平台>/bin/node   那台机器没有合适的 Node 时才有
//   deps/<依赖标识>/node_modules         运行时依赖
//   releases/<版本标识>/                 程序本身，node_modules 链到对应的依赖层
// 全程只用 ssh 执行命令和标准输入输出，不需要 scp、rsync 或端口转发。
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { SATELLITE_APP, type MachineConfig } from '../config.js';
import { BUILD_ID, SHIPPED_CODE, buildIdsOf, runtimeClosure, runtimeModules } from './build.js';
import { READY_PREFIX, SATELLITE_DIR, satelliteCommand } from './link.js';
import { NODE_RUNTIME, type RuntimePlatform } from './node-runtime.js';
import { RuntimeError, isRuntimePlatform, runtimeArchive, runtimeName } from './runtime.js';

const OUTPUT_MAX = 8000;

export interface RemoteResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 在远程机器上执行一条命令（起始目录是家目录），可以给它标准输入。 */
export type RemoteRun = (command: string, input: Buffer | Readable | null) => Promise<RemoteResult>;

export function sshRun(machine: MachineConfig): RemoteRun {
  return (command, input) => new Promise((resolve) => {
    const child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', machine.ssh, command], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout = (stdout + String(d)).slice(-OUTPUT_MAX); });
    child.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-OUTPUT_MAX); });
    child.stdin.on('error', () => { /* ssh 早退时忽略 EPIPE */ });
    // 远程命令提前结束时不再读输入：否则往这里写数据的一方会一直等下去
    const done = (result: RemoteResult) => {
      if (input !== null && !Buffer.isBuffer(input)) input.destroy();
      resolve(result);
    };
    child.on('error', (err) => done({ code: 127, stdout, stderr: err.message }));
    child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
    if (input === null) child.stdin.end();
    else if (Buffer.isBuffer(input)) child.stdin.end(input);
    else input.pipe(child.stdin);
  });
}

/** 这个 Node 能不能用：存在、能运行、版本不低于 22.13。在远程机器的 sh 里定义成函数 usable。 */
const USABLE = `usable() {
  [ -x "$1" ] && "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' >/dev/null 2>&1 </dev/null
}`;

/**
 * 远程机器上的启动脚本，网关每次连接都执行它。
 *   run <版本标识>                         运行那一版助手程序，没装就告诉网关
 *   run --put-runtime <名称>               从标准输入接收官方的 Node 压缩包，只取其中的 bin/node
 *   run --put-deps <依赖标识>              接收依赖
 *   run --put-release <版本标识> <依赖标识>  接收程序，并清掉不再用的旧版本
 *   run --statusline [--pipe]              Claude Code 的状态栏命令：把额度存下来给手机看，总用最近装的那一版
 *   run --use-node（路径从标准输入读）| --use-runtime <名称>   确认这个 Node 能用，以后用它
 * 写文件的几个子命令把权限收紧到只有本人可读；运行助手程序时不改，和那台机器上平时的行为一致。
 */
export const LAUNCHER = `#!/bin/sh
# herdr-web 远程助手的启动脚本，由 herdr-web machine-setup 生成，再次运行时会被覆盖。
set -eu
base="$HOME/${SATELLITE_DIR}"
# 状态栏命令在这里存额度，助手程序从这里读：两边的环境变量可能不同，所以固定一处
HERDR_WEB_USAGE_DIR="$HOME/.local/state/${SATELLITE_APP}/usage"
export HERDR_WEB_USAGE_DIR
${USABLE}
hex() {
  case "$1" in ''|*[!a-f0-9]*) exit 2 ;; esac
}
plain() {
  case "$1" in ''|.*|*[!A-Za-z0-9._-]*) exit 2 ;; esac
}
# 把标准输入里的压缩包解到临时目录，完整之后才由 place 换到目标位置。
# 中途失败或连接断开时把临时目录删掉，不留半份文件。
tmp=''
trap 'if [ -n "$tmp" ]; then rm -rf "$tmp"; fi' EXIT
trap 'exit 1' HUP INT TERM
unpack() {
  dest="$1"
  shift
  tmp="\${dest%/*}/.incoming-$$"
  rm -rf "$tmp"
  mkdir -p "$tmp"
  tar -xzf - -C "$tmp" "$@"
}
place() {
  rm -rf "$dest"
  mv "$tmp" "$dest"
  tmp=''
}
use() {
  if ! usable "$1"; then
    printf 'result=unusable\\n'
    exit 0
  fi
  printf '%s\\n' "$1" > "$base/node"
  # 不再用的 Node 不留着
  for old in "$base"/runtime/*; do
    [ -d "$old" ] || continue
    case "$1" in "$old"/*) ;; *) rm -rf "$old" ;; esac
  done
  printf 'result=ok\\nnode=%s\\nversion=%s\\n' "$1" "$("$1" --version)"
}
case "\${1:-}" in
  --put-runtime)
    plain "\${2:-}"
    umask 077
    unpack "$base/runtime/$2" --strip-components=1 "$2/bin/node"
    place
    printf 'result=ok\\n'
    ;;
  --put-deps)
    hex "\${2:-}"
    umask 077
    unpack "$base/deps/$2"
    place
    printf 'result=ok\\n'
    ;;
  --put-release)
    hex "\${2:-}"
    hex "\${3:-}"
    umask 077
    unpack "$base/releases/$2"
    # 先接好依赖再就位：这个目录一旦出现就是完整可用的
    ln -s "../../deps/$3/node_modules" "$tmp/node_modules"
    place
    # 只留最近装的 3 个版本，网关换回上一版时不用重装；没有版本再用的依赖一并清掉
    ls -1t "$base/releases" | tail -n +4 | while read -r old; do rm -rf "$base/releases/$old"; done
    for layer in "$base"/deps/*; do
      [ -d "$layer" ] || continue
      used=no
      for release in "$base"/releases/*; do
        if [ "$(readlink "$release/node_modules" 2>/dev/null || true)" = "../../deps/\${layer##*/}/node_modules" ]; then used=yes; fi
      done
      if [ "$used" = no ]; then rm -rf "$layer"; fi
    done
    printf 'result=ok\\n'
    ;;
  --statusline)
    shift
    release=$(ls -1t "$base/releases" 2>/dev/null | head -n 1)
    js="$base/releases/$release/dist/server/usage/statusline.js"
    # 助手程序不完整时不能弄坏用户自己的状态栏：原样放行
    if [ -z "$release" ] || [ ! -f "$js" ] || [ ! -f "$base/node" ]; then
      if [ "\${1:-}" = --pipe ]; then exec cat; fi
      exit 0
    fi
    umask 077
    mkdir -p "$HERDR_WEB_USAGE_DIR" 2>/dev/null || true
    exec "$(cat "$base/node")" "$js" "$@"
    ;;
  --use-node)
    # 路径从标准输入读，不经过命令行：里面有空格之类的字符也不会被拆开
    IFS= read -r path || true
    umask 077
    use "\${path:-}"
    ;;
  --use-runtime)
    plain "\${2:-}"
    umask 077
    use "$base/runtime/$2/bin/node"
    ;;
  *)
    hex "\${1:-}"
    cli="$base/releases/$1/dist/server/cli.js"
    if [ ! -f "$cli" ] || [ ! -f "$base/node" ]; then
      printf '${READY_PREFIX}missing\\n'
      exit 3
    fi
    exec "$(cat "$base/node")" "$cli" satellite
    ;;
esac
`;

/**
 * 第一步：只看不写。参数：版本标识、依赖标识、固定的 Node 版本、Node 的选择
 * （- 自动找；bundled 不找，用自带的；其他是配置里指定的路径）。输出若干行 键=值。
 */
export const DETECT = `set -u
build="\${1:-}"
deps="\${2:-}"
pinned="\${3:-}"
choice="\${4:--}"
base="$HOME/${SATELLITE_DIR}"
${USABLE}
os=$(uname -s 2>/dev/null | tr 'A-Z' 'a-z')
arch=$(uname -m 2>/dev/null)
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
esac
# 官方构建只有 glibc 的。先问系统是不是 glibc：有些 glibc 的机器上也装着 musl 的加载器。
# 两样都认不出来时照常试，装过去跑不起来会如实报告。
libc=''
if [ "$os" = linux ]; then
  if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then libc=glibc
  elif ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; then libc=musl
  fi
fi
runtime="node-$pinned-$os-$arch"
node=''
case "$choice" in
  bundled) ;;
  -)
    # ssh 直接执行命令时不会读登录脚本，PATH 里常常没有用版本管理器装的 Node：常见位置都看一遍
    for candidate in \\
      "$(command -v node 2>/dev/null || true)" \\
      "$("\${SHELL:-sh}" -lc 'command -v node' 2>/dev/null </dev/null | tail -n 1 || true)" \\
      $(ls -1d "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node 2>/dev/null | sort -r || true) \\
      "$HOME/.volta/bin/node" "$HOME/.local/bin/node" /usr/local/bin/node /opt/homebrew/bin/node; do
      [ -n "$candidate" ] || continue
      if usable "$candidate"; then node="$candidate"; break; fi
    done
    ;;
  *)
    if usable "$choice"; then node="$choice"; fi
    ;;
esac
have() {
  if [ -e "$1" ]; then printf '%s=yes\\n' "$2"; else printf '%s=no\\n' "$2"; fi
}
printf 'result=ok\\nplatform=%s-%s\\nlibc=%s\\nnode=%s\\n' "$os" "$arch" "$libc" "$node"
if [ -f "$base/releases/$build/dist/server/cli.js" ] &&
  [ "$(readlink "$base/releases/$build/node_modules" 2>/dev/null || true)" = "../../deps/$deps/node_modules" ]; then
  printf 'release=yes\\n'
else
  printf 'release=no\\n'
fi
have "$base/deps/$deps/node_modules" deps
have "$base/runtime/$runtime/bin/node" runtime
`;

/** 第二步：建好目录，写入启动脚本。之后的传输都交给启动脚本。 */
export const INSTALL_LAUNCHER = `set -eu
base="$HOME/${SATELLITE_DIR}"
umask 077
mkdir -p "$base/releases" "$base/deps" "$base/runtime"
cat > "$base/run.new" <<'HERDR_WEB_LAUNCHER'
${LAUNCHER}HERDR_WEB_LAUNCHER
chmod 700 "$base/run.new"
mv "$base/run.new" "$base/run"
printf 'result=ok\\n'
`;

export interface SetupResult {
  build: string;
  node: string;
  nodeVersion: string;
  /** 用的是这次或以前给它配的 Node，而不是那台机器上原有的。 */
  bundledNode: boolean;
  /** 这次传了哪几层；全空表示都已经是最新的。 */
  sent: Array<'runtime' | 'deps' | 'release'>;
}

export type SetupErrorCode =
  | 'unreachable' | 'no_node' | 'unsupported_platform' | 'download_failed' | 'checksum_mismatch'
  | 'transfer_failed' | 'not_built' | 'broken';

export class SetupError extends Error {
  constructor(readonly code: SetupErrorCode, detail = '') {
    super(detail);
    this.name = 'SetupError';
  }
}

export interface SetupOptions {
  /** 配置里的 node：省略时自动找，找不到就配一份；"bundled" 不找，直接用自带的；其他是那台机器上的路径。 */
  node?: string;
  /** 依赖和程序即使标识相同也重传一遍：远程那份坏了，或者依赖的内容改过而版本号没变。 */
  force?: boolean;
  /** 取这个平台的官方 Node 压缩包在本机的位置（测试里换掉，不联网）。 */
  runtime?: (platform: RuntimePlatform) => Promise<string>;
  /** 要花时间的步骤开始时告诉用户。 */
  onStep?(step: 'download' | 'runtime' | 'deps' | 'release'): void;
}

function fields(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return out;
}

/** 最后一行有内容的报错，用来告诉用户为什么失败。 */
function lastLine(text: string): string {
  return text.trim().split('\n').at(-1)?.trim() ?? '';
}

/** 把本机的几个路径打成压缩包，交给远程的启动脚本。 */
async function send(run: RemoteRun, command: string, root: string, paths: readonly string[]): Promise<void> {
  const tar = spawn('tar', ['-czf', '-', '-C', root, ...paths], { stdio: ['ignore', 'pipe', 'pipe'] });
  let tarError = '';
  tar.stderr.on('data', (d) => { tarError = (tarError + String(d)).slice(-OUTPUT_MAX); });
  const packed = new Promise<number>((resolve) => {
    tar.on('error', () => resolve(127));
    tar.on('close', (code) => resolve(code ?? 1));
  });
  const received = await run(command, tar.stdout);
  if (received.code !== 0 || fields(received.stdout).result !== 'ok') {
    // 远程一侧没收完就结束了：tar 还卡在写管道上，不停掉它这里永远等不到结果
    tar.stdout.destroy();
    tar.kill();
    await packed;
    throw new SetupError('transfer_failed', lastLine(received.stderr));
  }
  if (await packed !== 0) throw new SetupError('transfer_failed', lastLine(tarError));
}

/** root 是要装过去的那份程序的根目录（里面有 dist、package.json 和 node_modules）。 */
export async function setupMachine(root: string, run: RemoteRun, opts: SetupOptions = {}): Promise<SetupResult> {
  if (!existsSync(join(root, 'dist/server/cli.js'))) throw new SetupError('not_built');
  const closure = runtimeClosure(root);
  const { build, deps } = buildIdsOf(root);
  if (!BUILD_ID.test(build) || !BUILD_ID.test(deps)) throw new SetupError('not_built');
  const launcher = `${SATELLITE_DIR}/run`;

  const detected = await run(`sh -s -- ${build} ${deps} ${NODE_RUNTIME.version} ${opts.node ?? '-'}`, Buffer.from(DETECT));
  const found = fields(detected.stdout);
  if (detected.code !== 0 || found.result !== 'ok') throw new SetupError('unreachable', lastLine(detected.stderr));

  // 用那台机器上现成的 Node，还是给它配一份
  const explicit = opts.node !== undefined && opts.node !== 'bundled';
  let runtime: { platform: RuntimePlatform; name: string } | null = null;
  if (!found.node) {
    if (explicit) throw new SetupError('no_node');
    const platform = found.platform ?? '';
    if (!isRuntimePlatform(platform) || found.libc === 'musl') {
      throw new SetupError('unsupported_platform', found.libc === 'musl' ? `${platform}, musl` : platform);
    }
    runtime = { platform, name: runtimeName(platform) };
  }
  // 先在本机把 Node 准备好：下载失败时远程机器上什么都还没写
  let archive: string | null = null;
  if (runtime && found.runtime !== 'yes') {
    opts.onStep?.('download');
    try {
      archive = await (opts.runtime ?? runtimeArchive)(runtime.platform);
    } catch (err) {
      if (err instanceof RuntimeError) throw new SetupError(err.code, err.message);
      throw err;
    }
  }

  const installed = await run('sh -s', Buffer.from(INSTALL_LAUNCHER));
  if (installed.code !== 0 || fields(installed.stdout).result !== 'ok') throw new SetupError('unreachable', lastLine(installed.stderr));

  const sent: SetupResult['sent'] = [];
  if (runtime && archive) {
    opts.onStep?.('runtime');
    const received = await run(`exec ${launcher} --put-runtime ${runtime.name}`, createReadStream(archive));
    if (received.code !== 0 || fields(received.stdout).result !== 'ok') throw new SetupError('transfer_failed', lastLine(received.stderr));
    sent.push('runtime');
  }
  const chosen = fields((runtime
    ? await run(`exec ${launcher} --use-runtime ${runtime.name}`, null)
    : await run(`exec ${launcher} --use-node`, Buffer.from(`${found.node}\n`))).stdout);
  // 配过去的 Node 跑不起来：多半是系统太旧（官方构建要求 glibc 2.28 以上）
  if (chosen.result !== 'ok' || !chosen.node) throw new SetupError(runtime ? 'unsupported_platform' : 'no_node', found.platform ?? '');

  if (found.deps !== 'yes' || opts.force) {
    opts.onStep?.('deps');
    await send(run, `exec ${launcher} --put-deps ${deps}`, root, runtimeModules(closure));
    sent.push('deps');
  }
  if (found.release !== 'yes' || opts.force) {
    opts.onStep?.('release');
    await send(run, `exec ${launcher} --put-release ${build} ${deps}`, root, SHIPPED_CODE);
    sent.push('release');
  }

  // 装完真的启动一次：少了依赖、Node 起不来这类问题在这里就能发现，不用等到手机上看不到 agent
  const started = await run(satelliteCommand(build), null);
  if (!started.stdout.includes(`${READY_PREFIX}ready:${build}`)) throw new SetupError('broken', lastLine(started.stderr));
  return { build, node: chosen.node, nodeVersion: chosen.version ?? '', bundledNode: runtime !== null, sent };
}
