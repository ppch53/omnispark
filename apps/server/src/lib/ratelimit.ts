import type { Clock } from "../clock.js";
import type { AppDeps } from "../deps.js";
import { ApiException } from "./errors.js";

export interface RateLimitResult {
  ok: boolean;
  retryAfterSec: number;
}

export interface RateLimiter {
  hit(bucket: string, key: string, opts: { limit: number; windowMs: number }): RateLimitResult;
  purge(): void;
}

export function createRateLimiter(clock: Clock): RateLimiter {
  const windows = new Map<string, number[]>();

  return {
    hit(bucket, key, { limit, windowMs }) {
      const now = clock.now();
      const id = `${bucket}:${key}`;
      let entries = windows.get(id);
      if (!entries) {
        entries = [];
        windows.set(id, entries);
      }
      const cutoff = now - windowMs;
      while (entries.length > 0 && entries[0]! <= cutoff) entries.shift();
      if (entries.length >= limit) {
        const oldest = entries[0]!;
        return {
          ok: false,
          retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
        };
      }
      entries.push(now);
      return { ok: true, retryAfterSec: 0 };
    },
    purge() {
      const now = clock.now();
      for (const [id, entries] of windows) {
        const cutoff = now - 24 * 3600 * 1000;
        while (entries.length > 0 && entries[0]! <= cutoff) entries.shift();
        if (entries.length === 0) windows.delete(id);
      }
    },
  };
}

export function enforceRateLimit(
  deps: AppDeps,
  bucket: string,
  key: string,
  opts: { limit: number; windowMs: number },
): void {
  const result = deps.limiter.hit(bucket, key, opts);
  if (!result.ok) {
    throw new ApiException(429, "rate_limited", { retryable: true, retryAfterSec: result.retryAfterSec });
  }
}
