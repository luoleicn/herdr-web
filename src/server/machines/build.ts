// 网关和远程机器上的助手进程必须是同一份程序、同一套依赖：接口稍有不同，转发的请求和回答就对不上。
// 这里从程序文件和实际装着的依赖算出标识。远程机器按标识分层存放（程序、依赖各一层），
// 网关启动助手进程时点名要自己的那一版。
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/** 程序这一层发到远程机器上的内容，相对程序根目录。 */
export const SHIPPED_CODE = ['dist/server', 'dist/shared', 'package.json'] as const;

export const BUILD_ID = /^[a-f0-9]{16}$/;

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (/\.[jt]s$/.test(entry.name)) yield path;
  }
}

type PackageJson = { version?: string } & Partial<Record<'dependencies' | 'optionalDependencies' | 'peerDependencies', Record<string, string>>>;

function readPackage(dir: string): PackageJson | null {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageJson;
  } catch {
    return null;
  }
}

/** 一个运行时依赖：dir 是它在 node_modules 下的位置（用 / 分隔）。 */
export interface RuntimePackage {
  dir: string;
  version: string;
}

/**
 * 运行时用到的全部依赖。从 package.json 的 dependencies 出发，按 Node 找包的顺序把依赖的依赖都找出来；
 * 开发目录里的构建工具不在其中。结果按位置排序。
 */
export function runtimeClosure(root: string): RuntimePackage[] {
  const modules = join(root, 'node_modules');
  const own = readPackage(root);
  if (!own || !existsSync(modules)) throw new Error('找不到 package.json 或 node_modules，请先安装依赖');
  const found = new Map<string, RuntimePackage>();
  const queue = Object.keys(own.dependencies ?? {}).map((name) => ({ from: root, name }));
  for (let next = queue.pop(); next; next = queue.pop()) {
    let dir: string | null = null;
    for (let at = next.from; ; at = dirname(at)) {
      const candidate = join(at, 'node_modules', next.name);
      if (existsSync(join(candidate, 'package.json'))) {
        dir = candidate;
        break;
      }
      if (at === root || dirname(at) === at) break;
    }
    // 没装的可选依赖找不到，跳过
    if (!dir || found.has(dir)) continue;
    const pkg = readPackage(dir);
    found.set(dir, { dir: relative(modules, dir).split(sep).join('/'), version: pkg?.version ?? '' });
    for (const name of Object.keys({ ...pkg?.dependencies, ...pkg?.optionalDependencies, ...pkg?.peerDependencies })) {
      queue.push({ from: dir, name });
    }
  }
  return [...found.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1));
}

/** 依赖这一层要发的目录：装在最外层的包。嵌套在别的包里面的随那个包一起发。 */
export function runtimeModules(closure: RuntimePackage[]): string[] {
  const top = new Set<string>();
  for (const { dir } of closure) {
    const parts = dir.split('/');
    top.add(parts[0]!.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!);
  }
  return [...top].sort().map((name) => `node_modules/${name}`);
}

function digest(parts: Array<string | Buffer>): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part).update('\0');
  return hash.digest('hex').slice(0, 16);
}

/** 依赖这一层的标识：每个包的位置和版本。lock 文件在部署出来的版本里已经删掉，所以看实际装着的。 */
export function depsIdOf(closure: RuntimePackage[]): string {
  return digest(closure.map((p) => `${p.dir}@${p.version}`));
}

export interface BuildIds {
  /** 整个版本的标识：程序和依赖有一处不同就不同。 */
  build: string;
  deps: string;
}

/** root 是程序根目录；code 是 server 和 shared 所在的子目录（构建后是 dist，测试里是 src）。 */
export function buildIdsOf(root: string, code = 'dist'): BuildIds {
  const deps = depsIdOf(runtimeClosure(root));
  const parts: Array<string | Buffer> = ['package.json', readFileSync(join(root, 'package.json')), 'deps', deps];
  for (const dir of ['server', 'shared']) {
    const base = join(root, code, dir);
    for (const path of files(base)) parts.push(`${dir}/${relative(base, path).split(sep).join('/')}`, readFileSync(path));
  }
  return { build: digest(parts), deps };
}

const codeDir = resolve(import.meta.dirname, '../..');
let own: string | null = null;

/** 正在运行的这份程序的标识。 */
export function buildId(): string {
  return own ??= buildIdsOf(resolve(codeDir, '..'), relative(resolve(codeDir, '..'), codeDir)).build;
}
