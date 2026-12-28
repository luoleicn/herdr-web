// 更新给远程机器配的 Node 版本：取官方的 SHASUMS256.txt，校验发布者的签名，把版本和各平台的摘要写进
// src/server/machines/node-runtime.ts。生成的改动要人工看过再提交。
//
// 用法：node scripts/update-node-runtime.mjs v24.24.0 --keyring <pubring.kbx>
//   --keyring         Node 发布者的公钥环，取自 https://github.com/nodejs/release-keys 的 gpg/pubring.kbx
//   --skip-signature  不校验签名，只信任这次到 nodejs.org 的 HTTPS 连接
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'];
const [version, ...flags] = process.argv.slice(2);
const keyring = flags.includes('--keyring') ? flags[flags.indexOf('--keyring') + 1] : null;
const skip = flags.includes('--skip-signature');
if (!/^v\d+\.\d+\.\d+$/.test(version ?? '') || (!keyring && !skip)) {
  console.error('用法：node scripts/update-node-runtime.mjs <版本，如 v24.24.0> (--keyring <pubring.kbx> | --skip-signature)');
  process.exit(2);
}

const base = `https://nodejs.org/dist/${version}`;
async function get(name) {
  const res = await fetch(`${base}/${name}`, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

const sums = await get('SHASUMS256.txt');
if (keyring) {
  const dir = mkdtempSync(join(tmpdir(), 'node-sums-'));
  try {
    writeFileSync(join(dir, 'SHASUMS256.txt'), sums);
    writeFileSync(join(dir, 'SHASUMS256.txt.sig'), await get('SHASUMS256.txt.sig'));
    execFileSync('gpgv', ['--keyring', keyring, join(dir, 'SHASUMS256.txt.sig'), join(dir, 'SHASUMS256.txt')], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log('签名校验通过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  console.log('没有校验签名：摘要只由这次到 nodejs.org 的 HTTPS 连接担保');
}

const digests = new Map();
for (const line of sums.toString('utf8').split('\n')) {
  const m = /^([a-f0-9]{64})\s+node-v[\d.]+-([a-z0-9-]+)\.tar\.gz$/.exec(line.trim());
  if (m) digests.set(m[2], m[1]);
}
const missing = PLATFORMS.filter((p) => !digests.has(p));
if (missing.length) throw new Error(`SHASUMS256.txt 里没有这些平台：${missing.join(', ')}`);

const file = new URL('../src/server/machines/node-runtime.ts', import.meta.url);
writeFileSync(file, `// 由 scripts/update-node-runtime.mjs 生成，不要手改。
// 远程机器上没有合适的 Node 时，machine-setup 给它配这一版官方构建，放在助手程序自己的目录里。
// 摘要来自 nodejs.org 的 SHASUMS256.txt；下载的文件对不上摘要就不用，所以可以放心换镜像下载。
export const NODE_RUNTIME = {
  version: '${version}',
  sha256: {
${PLATFORMS.map((p) => `    '${p}': '${digests.get(p)}',`).join('\n')}
  },
} as const;

export type RuntimePlatform = keyof typeof NODE_RUNTIME.sha256;
`);
console.log(`已写入 ${version} 的 ${PLATFORMS.length} 个平台摘要`);
