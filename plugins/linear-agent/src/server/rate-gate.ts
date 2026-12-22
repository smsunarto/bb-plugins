/**
 * The one gate every Linear GraphQL call of a workspace passes (Linear.request).
 * Linear allows an OAuth app 5,000 requests an hour per app user, and every
 * session in a workspace acts as the same app user, so the gate is per
 * workspace.
 *
 * - A token bucket refills at RATE_PER_HOUR (3,600/h, one a second) and holds
 *   at most BURST. Every call spends one (a pair pays both up front), so the
 *   plugin never sends more than 3,600 + BURST GraphQL requests an hour per
 *   workspace. Token refreshes go to Linear's token endpoint, not through the
 *   gate: at most one a day per workspace.
 * - Streamed activities (`stream`) only take a token while STREAM_RESERVE stay
 *   behind, so acknowledgements, responses, errors, links and issue updates
 *   always find one.
 * - Calls that must go together are admitted together: the first takes both
 *   tokens (`tokens: 2`) and the second none, so a low bucket never lets the
 *   first through and starves the second. The issue read pays for the move,
 *   and an exactly-once activity create pays for the lookup that confirms it.
 * - A 429 closes the workspace until its Retry-After (60 s when Linear gave
 *   none) for every caller, prepaid ones included. The deadline is saved
 *   (`BlockStore`), so a reload keeps it.
 *
 * The gate never waits: `take` says when to come back, and the caller moves
 * its row's deadline there instead of holding a worker.
 */

export const RATE_PER_HOUR = 3_600;
export const BURST = 90;
const TOKEN_MS = 3_600_000 / RATE_PER_HOUR;
const BLOCK_KEY = "linear.blockedUntil:";
const REFILL_KEY = "linear.fullAt:";
export const STREAM_RESERVE = 10;
/** How long a 429 without Retry-After closes the workspace. */
export const DEFAULT_BLOCK_MS = 60_000;

/** How a call is admitted: `stream` keeps the reserve; `tokens` is what it costs (default 1). */
export interface Admission {
  stream?: boolean;
  /** Data-plane reads and writes share a smaller, rolling hourly allowance. */
  data?: string;
  tokens?: number;
}

/** Persistent timestamps, keyed separately for 429s and token refill. */
export interface BlockStore {
  load(key: string): number | null;
  save(key: string, until: number): void;
}

interface Bucket {
  fullAt: number;
  blockedUntil: number;
  dataUntil: number;
  endpointUntil: Map<string, number>;
  usage: { at: number; points: number }[];
}

const DATA_REQUESTS = 3_000;
const DATA_POINTS = 2_400_000;
const MAX_QUERY_COST = 10000;
const REQUEST_RESERVE = 10;
const COMPLEXITY_RESERVE = 10000;

/** Per-run estimate only. Keep the last known limit across missing headers,
 * charging each intervening response at the worst-case cost. */
export class UpstreamBudget {
  private requests = Infinity;
  private points = Infinity;

  observe(headers: Headers) {
    const requests = headers.get("x-ratelimit-requests-remaining");
    const points = headers.get("x-ratelimit-complexity-remaining");
    this.requests =
      requests !== null && Number.isFinite(Number(requests)) ? Number(requests) : this.requests - 1;
    this.points =
      points !== null && Number.isFinite(Number(points))
        ? Number(points)
        : this.points - MAX_QUERY_COST;
  }

  headroom() {
    return Math.max(
      0,
      Math.min(
        this.requests - REQUEST_RESERVE,
        Math.floor((this.points - COMPLEXITY_RESERVE) / MAX_QUERY_COST),
      ),
    );
  }
}

export class RateGate {
  private readonly buckets = new Map<string, Bucket>();

  private readonly blocks: BlockStore;

  constructor(blocks: BlockStore) {
    this.blocks = blocks;
  }

  private bucket(organizationId: string, now: number): Bucket {
    let bucket = this.buckets.get(organizationId);
    if (bucket === undefined) {
      bucket = {
        fullAt: this.blocks.load(REFILL_KEY + organizationId) ?? now,
        dataUntil: 0,
        endpointUntil: new Map(),
        usage: [],
        blockedUntil: this.blocks.load(BLOCK_KEY + organizationId) ?? 0,
      };
      this.buckets.set(organizationId, bucket);
    }
    return bucket;
  }

  /** Spends the call's tokens and returns 0, or returns how many ms to wait before asking again. */
  take(organizationId: string, now: number, admission: Admission = {}): number {
    const bucket = this.bucket(organizationId, now);
    if (now < bucket.blockedUntil) return bucket.blockedUntil - now;
    const cost = admission.tokens ?? 1;
    const needed = cost + (admission.stream ? STREAM_RESERVE : 0);
    // Each token spent pushes the full-refill instant one tick into the
    // future. Reading an earlier clock can never move that instant back.
    const fullAt = Math.max(now, bucket.fullAt);
    const wait = fullAt - now - (BURST - needed) * TOKEN_MS;
    if (needed > 0 && wait > 0) return Math.ceil(wait);
    if (cost > 0) {
      const next = fullAt + cost * TOKEN_MS;
      this.blocks.save(REFILL_KEY + organizationId, next);
      bucket.fullAt = next;
    }
    return 0;
  }

  /** Worst-case foreground calls remaining in the rolling hour. This snapshot
   * spends no tokens and grants no admission. All calls still pass admitData. */
  dataHeadroom(org: string, now: number) {
    const bucket = this.bucket(org, now);
    if (Math.max(bucket.blockedUntil, bucket.dataUntil) > now) return 0;
    let requests = DATA_REQUESTS;
    let points = DATA_POINTS;
    for (const charge of bucket.usage) {
      if (charge.at + 3600000 <= now) continue;
      requests--;
      points -= charge.points;
    }
    return Math.max(0, Math.min(requests, Math.floor(points / MAX_QUERY_COST)));
  }

  /** Charge the maximum query cost until Linear reports the actual cost.
   * A missing header leaves that conservative reservation in place. */
  admitData(org: string, now: number, background: boolean, endpoint = "default") {
    const bucket = this.bucket(org, now);
    const usage = bucket.usage;
    while (usage[0] && usage[0].at + 3600000 <= now) usage.shift();
    const ceiling = background ? 2_400 : DATA_REQUESTS;
    const points = usage.reduce((sum, r) => sum + r.points, 0);
    const until = Math.max(bucket.dataUntil, bucket.endpointUntil.get(endpoint) ?? 0);
    if (until > now) return until - now;
    if (usage.length >= ceiling || points + MAX_QUERY_COST > (background ? 2_000_000 : DATA_POINTS))
      return (usage[0]?.at ?? now) + 3600000 - now;
    const wait = this.take(org, now, { stream: background });
    if (wait) return wait;
    const charge = { at: now, points: MAX_QUERY_COST };
    usage.push(charge);
    let responded = false;
    return (headers: Headers | null) => {
      // Finalization without a response still counts as a request.
      if (!headers) {
        if (!responded) charge.points = 500;
        return;
      }
      responded = true;
      const actual = Number(headers.get("x-complexity"));
      if (actual > 0 && Number.isFinite(actual)) charge.points = actual;
      for (const [kind, reserve] of [
        ["requests", REQUEST_RESERVE],
        ["endpoint-requests", 1],
        ["complexity", COMPLEXITY_RESERVE],
      ] as const) {
        const prefix = "x-ratelimit-" + kind;
        const remaining = headers.get(prefix + "-remaining");
        const reset = headers.get(prefix + "-reset");
        if (reset === null) continue;
        const until = Number(reset);
        if (remaining === null || Number(remaining) > reserve || !Number.isFinite(until)) continue;
        if (kind === "endpoint-requests")
          bucket.endpointUntil.set(
            endpoint,
            Math.max(bucket.endpointUntil.get(endpoint) ?? 0, until),
          );
        else bucket.dataUntil = Math.max(bucket.dataUntil, until);
      }
    };
  }

  /** Linear rate-limited the workspace: nothing goes until `until`. */
  block(organizationId: string, until: number, now: number): void {
    const bucket = this.bucket(organizationId, now);
    bucket.blockedUntil = Math.max(bucket.blockedUntil, until);
    this.blocks.save(BLOCK_KEY + organizationId, bucket.blockedUntil);
  }
}
