/** Bounded concurrency gate: per-key and global slots. Release fn is idempotent. */
export class ConcurrencyGate {
  private readonly perKey: number;
  private readonly global: number;
  private readonly counts = new Map<string, number>();
  private globalCount = 0;

  constructor(opts: { perKey: number; global: number }) {
    this.perKey = opts.perKey;
    this.global = opts.global;
  }

  tryAcquire(key: string): (() => void) | null {
    if (this.globalCount >= this.global) return null;
    const count = this.counts.get(key) ?? 0;
    if (count >= this.perKey) return null;
    this.counts.set(key, count + 1);
    this.globalCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = this.counts.get(key) ?? 0;
      if (n > 0) this.counts.set(key, n - 1);
      if (this.globalCount > 0) this.globalCount -= 1;
    };
  }
}
