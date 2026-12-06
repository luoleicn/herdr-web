import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// 未加载密钥文件时（例如测试）用随机密钥；网关启动时从数据目录加载，重启后标识保持不变。
let key: Buffer = randomBytes(32);

export function setIdentityKey(next: Buffer | null): void {
  key = next ?? randomBytes(32);
}

/** 读取或创建 32 字节的标识密钥（十六进制，文件 0600）。内容损坏时换一把新的。 */
export function loadIdentityKey(file: string): Buffer {
  try {
    const hex = readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    // 不存在：下面创建
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fresh = randomBytes(32);
  const tmp = join(dir, `.identity-${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmp, `${fresh.toString('hex')}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return fresh;
}

export function opaqueIdentity(scope: string, parts: unknown[]): string {
  return createHmac('sha256', key).update(JSON.stringify([scope, ...parts])).digest('hex');
}

export function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
