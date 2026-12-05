import { createHmac, randomBytes } from 'node:crypto';

const key = randomBytes(32);

export function opaqueIdentity(scope: string, parts: unknown[]): string {
  return createHmac('sha256', key).update(JSON.stringify([scope, ...parts])).digest('hex');
}

export function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
