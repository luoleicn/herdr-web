/** 全局令牌桶（前面有 TCP 回落/反代时 remote_addr 不可信，所以不按 IP）。 */
export class TokenBucket {
  private tokens: number;
  private last: number | null = null;

  constructor(private readonly o: { capacity: number; refillPerMs: number }) {
    this.tokens = o.capacity;
  }

  take(now: number): boolean {
    if (this.last !== null) {
      const elapsed = Math.max(0, now - this.last);
      this.tokens = Math.min(this.o.capacity, this.tokens + elapsed * this.o.refillPerMs);
    }
    this.last = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}
