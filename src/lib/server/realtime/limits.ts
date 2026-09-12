import "server-only";
import { problem } from "../problem";

/**
 * A per-key sliding window, for the endpoints that need a bucket of their own.
 *
 * http.ts's `rateLimit` option overrides the *limit* but still counts against
 * the caller's shared standard bucket, so a low override (10/min) trips on an
 * ordinary page load's worth of other requests. Public endpoints have no
 * principal to key on at all. Both use this instead, keyed by what they need
 * (user id, client address). Per instance, like http.ts's window — abuse
 * control, not billing.
 */
const buckets: Map<string, number[]> = ((globalThis as { __wissSlidingWindows?: Map<string, number[]> })
  .__wissSlidingWindows ??= new Map());

export function slidingWindow(key: string, limit: number, windowSeconds: number): void {
  const now = Date.now();
  const start = now - windowSeconds * 1000;
  const recent = (buckets.get(key) ?? []).filter((t) => t > start);
  if (recent.length >= limit) {
    throw problem.rateLimited(Math.max(1, Math.ceil((recent[0] + windowSeconds * 1000 - now) / 1000)));
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) if (v[v.length - 1] < start) buckets.delete(k);
  }
}
