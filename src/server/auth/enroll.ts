import { randomInt, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { readJson, writeJsonAtomic } from '../jsonfile.js';
import { sha256 } from './sessions.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
export const ENROLL_TTL_MS = 10 * 60 * 1000;
export const ENROLL_ATTEMPTS = 5;

interface EnrollRow {
  hash: string;
  expiresAt: number;
  attemptsLeft: number;
  id?: string;
}

export type EnrollCheck = 'ok' | 'invalid' | 'expired' | 'locked' | 'none';

function normalize(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '');
}

/** 一次性绑定码：同时只有一个有效码；10 分钟；错 5 次作废。 */
export class EnrollCodes {
  constructor(private readonly file: string) {}

  issue(now: number): string {
    let raw = '';
    for (let i = 0; i < 8; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
    const previous = this.row();
    writeJsonAtomic(this.file, { hash: sha256(raw), expiresAt: now + ENROLL_TTL_MS, attemptsLeft: ENROLL_ATTEMPTS, id: randomUUID() });
    if (previous) for (const name of ['used', 'attempts']) rmSync(this.marker(previous, name), { force: true });
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  }

  check(code: string, now: number): EnrollCheck {
    return this.verify(code, now).status;
  }

  verify(code: string, now: number): { status: Exclude<EnrollCheck, 'ok'> } | { status: 'ok'; generation: string; expiresAt: number } {
    const row = this.row();
    if (!row || readJson(this.marker(row, 'used'), false)) return { status: 'none' };
    const attempts = readJson(this.marker(row, 'attempts'), row.attemptsLeft);
    if (attempts <= 0) return { status: 'locked' };
    if (now >= row.expiresAt) return { status: 'expired' };
    if (sha256(normalize(code)) === row.hash) return { status: 'ok', generation: this.generation(row), expiresAt: row.expiresAt };
    // Attempts belong to this issuance; an in-flight request cannot overwrite a newly issued code.
    writeJsonAtomic(this.marker(row, 'attempts'), attempts - 1);
    return { status: 'invalid' };
  }

  consume(code: string, generation: string, now: number): boolean {
    const row = this.row();
    if (!row || this.generation(row) !== generation || now >= row.expiresAt || sha256(normalize(code)) !== row.hash ||
      readJson(this.marker(row, 'attempts'), row.attemptsLeft) <= 0) return false;
    try {
      writeFileSync(this.marker(row, 'used'), 'true', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    const current = this.row();
    return current !== null && this.generation(current) === generation;
  }

  isCurrent(generation: string, now: number): boolean {
    const row = this.row();
    return !!row && this.generation(row) === generation && now < row.expiresAt && !readJson(this.marker(row, 'used'), false);
  }

  private row(): EnrollRow | null {
    return readJson<EnrollRow | null>(this.file, null);
  }

  private generation(row: EnrollRow): string {
    return sha256(JSON.stringify([row.id, row.hash, row.expiresAt]));
  }

  private marker(row: EnrollRow, name: string): string {
    return `${this.file}.${this.generation(row)}.${name}`;
  }
}
