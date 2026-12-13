import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CachedJson, withFileLock } from '../jsonfile.js';

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const MAX_SESSIONS = 256;
export const MAX_SESSIONS_PER_DEVICE = 32;

interface SessionRow {
  hash: string;
  deviceId: string;
  expiresAt: number;
}

function isSessionList(v: unknown): v is SessionRow[] {
  return Array.isArray(v) && v.every((r) =>
    typeof r === 'object' && r !== null &&
    typeof (r as SessionRow).hash === 'string' && /^[0-9a-f]{64}$/i.test((r as SessionRow).hash) &&
    typeof (r as SessionRow).deviceId === 'string' &&
    typeof (r as SessionRow).expiresAt === 'number' && Number.isFinite((r as SessionRow).expiresAt));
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

  constructor(private readonly file: string) {
    this.store = new CachedJson<SessionRow[]>(file, [], isSessionList, false);
  }

  private mutate<T>(fn: (all: readonly SessionRow[]) => { next?: SessionRow[]; result: T }): T {
    return withFileLock(this.file, () => {
      this.store.invalidate();
      const { next, result } = fn(this.rows);
      if (next !== undefined) this.rows = next;
      return result;
    });
  }

  private get rows(): readonly SessionRow[] {
    return this.store.read();
  }

  private set rows(v: SessionRow[]) {
    this.store.write(v);
  }

  create(deviceId: string, now: number): string {
    const token = randomBytes(32).toString('base64url');
    const row: SessionRow = { hash: sha256(token), deviceId, expiresAt: now + SESSION_TTL_MS };
    this.mutate((all) => {
      const active = all.filter((r) => r.expiresAt > now);
      const others = active.filter((r) => r.deviceId !== deviceId);
      const own = active
        .filter((r) => r.deviceId === deviceId)
        .sort((a, b) => a.expiresAt - b.expiresAt)
        .slice(-(MAX_SESSIONS_PER_DEVICE - 1));
      const merged = [...others, ...own, row]
        .sort((a, b) => a.expiresAt - b.expiresAt)
        .slice(-MAX_SESSIONS);
      return { next: merged, result: undefined };
    });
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
    this.mutate((all) => {
      if (!all.some((r) => r.hash === h)) return { result: undefined };
      return { next: all.filter((r) => r.hash !== h), result: undefined };
    });
  }

  revokeDevice(deviceId: string): void {
    this.mutate((all) => {
      if (!all.some((r) => r.deviceId === deviceId)) return { result: undefined };
      return { next: all.filter((r) => r.deviceId !== deviceId), result: undefined };
    });
  }
}
