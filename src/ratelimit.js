// Source — in-memory fixed-window rate limiter.
//
// A simple, deterministic, per-key fixed-window counter. No external
// dependencies. Used to throttle anonymous/unauthenticated paths (the
// `source submit` contribution endpoint and Git push) so a single client
// cannot exhaust the server. Keys are typically the client address; limits
// and windows are configurable per route.

export class RateLimiter {
  constructor({ maxKeys = 100_000, store = null } = {}) {
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new Error('rate limiter maxKeys must be a positive safe integer');
    this.expirations = [];
    this.buckets = new Map(); // key -> { count, resetAt }
    this.maxKeys = maxKeys;
    this.store = store;
  }

  static validate({ limit, windowMs, cost = 1 }) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('rate limit must be a nonnegative safe integer');
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error('rate windowMs must be a positive safe integer');
    if (!Number.isFinite(cost)) throw new Error('rate cost must be finite');
  }

  // One indexed heap entry per bucket: saturated rejection never scans all
  // active clients, and expiry order is correct even with different windows.
  _swap(a, b) {
    const heap = this.expirations;
    [heap[a], heap[b]] = [heap[b], heap[a]];
    heap[a].heapIndex = a; heap[b].heapIndex = b;
  }

  _up(index) {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.expirations[parent].resetAt <= this.expirations[index].resetAt) break;
      this._swap(index, parent); index = parent;
    }
    return index;
  }

  _remove(bucket) {
    const heap = this.expirations;
    let index = bucket.heapIndex;
    const last = heap.pop();
    if (index < heap.length) {
      heap[index] = last; last.heapIndex = index;
      index = this._up(index);
      while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1;
        if (child + 1 < heap.length && heap[child + 1].resetAt < heap[child].resetAt) child++;
        if (heap[index].resetAt <= heap[child].resetAt) break;
        this._swap(index, child); index = child;
      }
    }
    this.buckets.delete(bucket.key);
  }

  // Fixed-window counter. Returns true if the request is allowed, false if the
  // key has exceeded `limit` within the current `windowMs` window.
  allow(key, { limit, windowMs, cost = 1 }) {
    RateLimiter.validate({ limit, windowMs, cost });
    const now = Date.now();
    if (this.store && typeof this.store.allowRateLimit === 'function') {
      return this.store.allowRateLimit(key, limit, windowMs, now, cost);
    }
    return this._allowInMemory(key, limit, windowMs, now, cost);
  }

  async allowAsync(key, { limit, windowMs, cost = 1 }) {
    RateLimiter.validate({ limit, windowMs, cost });
    const now = Date.now();
    if (this.store && typeof this.store.allowRateLimitAsync === 'function') {
      return this.store.allowRateLimitAsync(key, limit, windowMs, now, cost);
    }
    if (this.store && typeof this.store.allowRateLimit === 'function') {
      return this.store.allowRateLimit(key, limit, windowMs, now, cost);
    }
    return this._allowInMemory(key, limit, windowMs, now, cost);
  }

  _allowInMemory(key, limit, windowMs, now, cost = 1) {
    const safeCost = Math.min(1000, Math.max(1, Math.trunc(cost)));
    let b = this.buckets.get(key);
    if (b && now >= b.resetAt) { this._remove(b); b = null; }
    if (!b) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.expirations[0];
        if (!oldest || oldest.resetAt > now) return false;
        this._remove(oldest);
      }
      b = { key, count: 0, resetAt: now + windowMs, heapIndex: this.expirations.length };
      this.buckets.set(key, b);
      this.expirations.push(b);
      this._up(b.heapIndex);
    }
    if (b.count + safeCost > limit) return false;
    b.count += safeCost;
    return true;
  }

  // Clear all state (used by tests).
  reset() {
    this.buckets.clear();
    this.expirations.length = 0;
  }
}
