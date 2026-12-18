// Fixed-window rate limiter (in-memory; single-process deployment).
export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map(); // key -> {count, resetAt}
  }

  /** Returns {allowed, retryAfterSeconds}. limit<=0 disables limiting. */
  check(key) {
    if (!this.limit || this.limit <= 0) return { allowed: true, retryAfterSeconds: 0 };
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
    }
    // Opportunistic cleanup to bound memory.
    if (this.buckets.size > 10000) {
      for (const [k, v] of this.buckets) if (now >= v.resetAt) this.buckets.delete(k);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
}
