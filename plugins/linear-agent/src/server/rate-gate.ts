/**
 * The one gate every Linear GraphQL call of a workspace passes (Linear.request).
 * Linear allows an OAuth app 5,000 requests an hour per app user, and every
 * session in a workspace acts as the same app user, so the gate is per
 * workspace.
 *
 * - A token bucket refills at RATE_PER_HOUR (3,600/h, one a second) and holds
 *   at most BURST. Every call spends one, so the plugin never sends more than
 *   3,600 + BURST GraphQL requests an hour per workspace. Token refreshes go
 *   to Linear's token endpoint, not through the gate: at most one a day per
 *   workspace.
 * - Streamed activities (`stream`) only take a token while STREAM_RESERVE stay
 *   behind, so acknowledgements, responses, errors, links and issue updates
 *   always find one.
 * - A 429 closes the workspace until its Retry-After (60 s when Linear gave
 *   none) for every caller.
 *
 * The gate never waits: `take` says when to come back, and the caller moves
 * its row's deadline there instead of holding a worker.
 */

export const RATE_PER_HOUR = 3_600;
export const BURST = 30;
export const STREAM_RESERVE = 10;
/** How long a 429 without Retry-After closes the workspace. */
export const DEFAULT_BLOCK_MS = 60_000;

export type CallKind = "normal" | "stream";

interface Bucket {
  tokens: number;
  updatedAt: number;
  blockedUntil: number;
}

export class RateGate {
  private readonly buckets = new Map<string, Bucket>();

  private bucket(organizationId: string, now: number): Bucket {
    let bucket = this.buckets.get(organizationId);
    if (bucket === undefined) {
      bucket = { tokens: BURST, updatedAt: now, blockedUntil: 0 };
      this.buckets.set(organizationId, bucket);
    }
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(BURST, bucket.tokens + (elapsed * RATE_PER_HOUR) / 3_600_000);
    bucket.updatedAt = now;
    return bucket;
  }

  /** Spends a token and returns 0, or returns how many ms to wait before asking again. */
  take(organizationId: string, now: number, kind: CallKind = "normal"): number {
    const bucket = this.bucket(organizationId, now);
    if (now < bucket.blockedUntil) return bucket.blockedUntil - now;
    const needed = kind === "stream" ? 1 + STREAM_RESERVE : 1;
    if (bucket.tokens >= needed) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil(((needed - bucket.tokens) * 3_600_000) / RATE_PER_HOUR));
  }

  /** Linear rate-limited the workspace: nothing goes until `until`. */
  block(organizationId: string, until: number, now: number): void {
    const bucket = this.bucket(organizationId, now);
    bucket.blockedUntil = Math.max(bucket.blockedUntil, until);
  }
}
