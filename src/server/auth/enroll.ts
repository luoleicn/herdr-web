import { randomInt } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { readJson, writeJsonAtomic } from '../jsonfile.js';
import { sha256 } from './sessions.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
export const ENROLL_TTL_MS = 10 * 60 * 1000;
export const ENROLL_ATTEMPTS = 5;

interface EnrollRow {
  hash: string;
  expiresAt: number;
  attemptsLeft: number;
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
    writeJsonAtomic(this.file, { hash: sha256(raw), expiresAt: now + ENROLL_TTL_MS, attemptsLeft: ENROLL_ATTEMPTS });
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  }

  check(code: string, now: number): EnrollCheck {
    const row = readJson<EnrollRow | null>(this.file, null);
    if (!row) return 'none';
    if (row.attemptsLeft <= 0) return 'locked';
    if (now >= row.expiresAt) return 'expired';
    if (sha256(normalize(code)) === row.hash) return 'ok';
    row.attemptsLeft -= 1;
    writeJsonAtomic(this.file, row);
    return 'invalid';
  }

  consume(): void {
    if (existsSync(this.file)) rmSync(this.file);
  }
}
