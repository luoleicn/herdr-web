import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CachedJson } from '../jsonfile.js';

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

interface SessionRow {
  hash: string;
  deviceId: string;
  expiresAt: number;
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** 会话：文件里只存令牌的 sha256；30 天固定有效期，不续期。带 stat(ino/mtime) 校验缓存（见 DeviceStore）。 */
export class SessionStore {
  private readonly store: CachedJson<SessionRow[]>;

  constructor(file: string) {
    this.store = new CachedJson<SessionRow[]>(file, []);
  }

  private get rows(): readonly SessionRow[] {
    return this.store.read();
  }

  private set rows(v: SessionRow[]) {
    this.store.write(v);
  }

  create(deviceId: string, now: number): string {
    const token = randomBytes(32).toString('base64url');
    this.rows = this.rows
      .filter((r) => r.expiresAt > now)
      .concat({ hash: sha256(token), deviceId, expiresAt: now + SESSION_TTL_MS });
    return token;
  }

  verify(token: string, now: number): { deviceId: string } | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const h = sha256(token);
    const row = this.rows.find((r) => sameHash(r.hash, h));
    return row && now < row.expiresAt ? { deviceId: row.deviceId } : null;
  }

  revoke(token: string): void {
    const h = sha256(token);
    const all = this.rows;
    if (all.some((r) => r.hash === h)) this.rows = all.filter((r) => r.hash !== h);
  }

  revokeDevice(deviceId: string): void {
    this.rows = this.rows.filter((r) => r.deviceId !== deviceId);
  }
}
