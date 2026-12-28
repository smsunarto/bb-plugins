/**
 * The one gate every Linear GraphQL call of a workspace passes (Linear.request).
 * Every session in a workspace acts as the same app user, and Linear counts per
 * app user, so the gate is per workspace.
 *
 * Linear allows this app 10,000 requests and 4,000,000 complexity points an
 * hour: `x-ratelimit-requests-limit` and `x-ratelimit-complexity-limit` on live
 * responses, read 2026-12-28. (Its documentation still says 5,000 and
 * 2,000,000 for an OAuth app.) At worst the gate lets through 78% of the
 * requests and 90% of the points, and all but acknowledgements, responses and
 * errors stop at 75% of the points.
 *
 * - A token bucket refills at RATE_PER_HOUR (two a second) and holds at most
 *   BURST. Every call spends one, and a call that others must follow pays for
 *   those too. So an hour has at most RATE_PER_HOUR + BURST requests, and two
 *   more for each second such a follower was sent after it was paid for: under
 *   RATE_PER_HOUR + 2 * BURST while that takes less than 150 seconds (a call
 *   ends within 15). Two kinds of request are not counted: token refreshes,
 *   which go to Linear's token endpoint (at most one a day per workspace), and
 *   the one repeat of a session call whose access token was replaced meanwhile.
 * - Complexity is counted over a rolling hour, for every caller: MAX_QUERY_COST
 *   while a call runs, then the cost Linear reported. If it ended without one,
 *   its cost is a guess that holds back data calls only: MAX_QUERY_COST when
 *   Linear answered a data call, NO_COST otherwise. Session calls stop at
 *   SESSION_POINTS without the guesses, so neither an outage of failed
 *   responses nor a reload can keep an acknowledgement waiting. What this
 *   leaves out is the cost of calls that failed, and of prepaid calls that went
 *   ahead after others had filled their room.
 * - Reported points are saved by the ten minutes they were spent in, so a
 *   reload neither starts a second allowance nor makes old spending recent.
 * - Data reads and writes (`data`) stop in order (DATA_LIMITS): background
 *   reads first, then foreground reads, then a refresh that would end live
 *   reads, then writes. Each leaves more tokens in the bucket and stops at a
 *   lower hourly ceiling than the next, and sessions have the rest.
 * - A refresh may only pass foreground reads for REFRESH_CALLS calls in
 *   REFRESH_WINDOW_MS, a tenth of the refill, so repeated refreshes cannot
 *   starve the reads they are meant to spare. Beyond that it is a background read.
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

/** Linear's hourly limits for this app, measured 2026-12-28 (see above). */
export const LINEAR_REQUESTS = 10_000;
export const LINEAR_POINTS = 4_000_000;

export const RATE_PER_HOUR = 7_200;
export const BURST = 300;
/**
 * Complexity at which session calls stop in a rolling hour. Streamed
 * ones (steps and tool calls) stop first, so they leave points as well as
 * tokens to acknowledgements, responses and errors.
 */
export const SESSION_POINTS = { streamed: 3_000_000, session: 3_600_000 };
/** Tokens only acknowledgements, responses, errors, links and issue updates may take. */
export const STREAM_RESERVE = 10;
/**
 * Where each kind of data call stops: the tokens it leaves `behind`, and what
 * data has spent of the rolling hour. A foreground read must be able to wait
 * out its own `behind` from an empty bucket within data-rpc.ts's 3 seconds.
 */
export const DATA_LIMITS = {
  background: { behind: STREAM_RESERVE, requests: 4_800, points: 2_100_000 },
  foreground: { behind: 4, requests: 6_000, points: 2_600_000 },
  refresh: { behind: 2, requests: 6_300, points: 2_650_000 },
  write: { behind: 0, requests: 6_600, points: 2_700_000 },
};
/** How far a refresh may pass foreground reads: a tenth of the refill. */
export const REFRESH_CALLS = 120;
export const REFRESH_WINDOW_MS = 600_000;
const HOUR_MS = 3_600_000;
const TOKEN_MS = HOUR_MS / RATE_PER_HOUR;
const SLOT_MS = 600_000;
/** Slots a rolling hour can touch, each saved under its number modulo this. */
const SLOTS = HOUR_MS / SLOT_MS + 1;
const slotOf = (at: number) => Math.floor(at / SLOT_MS);
/** One saved number holds a slot and its points, so a reused key names its slot. */
const SLOT_SCALE = 10 * LINEAR_POINTS;
const packSlot = (slot: number, points: number) => slot * SLOT_SCALE + Math.ceil(points);
const BLOCK_KEY = "linear.blockedUntil:";
const REFILL_KEY = "linear.fullAt:";
const POINTS_KEY = "linear.points:";
/** How long a 429 without Retry-After closes the workspace. */
export const DEFAULT_BLOCK_MS = 60_000;

/** How a call is admitted: `stream` keeps the reserve; `tokens` is what it costs (default 1). */
export interface Admission {
  stream?: boolean;
  /** Data-plane reads and writes, by endpoint, share a smaller, rolling hourly allowance. */
  data?: string;
  /** The part of that allowance foreground reads leave alone, for a data call that may use it. */
  reserve?: Reserve | undefined;
  tokens?: number;
}
export type Reserve = "refresh" | "write";

/** How a data RPC's calls are admitted. A write's own checks are part of the write. */
export function dataAdmission(
  method: string,
  input: { background?: boolean | undefined; reserve?: Reserve | undefined },
): { stream: boolean; reserve?: Reserve | undefined } {
  if (/Create|Update|Upsert|Delete|Upload/.test(method)) return { stream: false, reserve: "write" };
  return { stream: input.background === true, reserve: input.reserve };
}

/** Persistent numbers: when a 429 ends, when the bucket is full, and recent points (`packSlot`). */
export interface BlockStore {
  load(key: string): number | null;
  save(key: string, value: number): void;
}

interface Bucket {
  fullAt: number;
  blockedUntil: number;
  dataUntil: number;
  endpointUntil: Map<string, number>;
  usage: Charge[];
  /** When `spending` last answered. */
  reportedAt: number;
}

/** One call in the rolling hour. */
interface Charge {
  at: number;
  points: number;
  data: boolean;
  /** Whether `points` is the most it can cost, what Linear reported, or a guess for data calls. */
  cost: "running" | "reported" | "guess";
  /** What `spending` counts it as; none for the total a reload restores. */
  endpoint?: string;
  priority?: keyof typeof DATA_LIMITS | "session" | "streamed";
}

/** Settles a call's cost from its response headers, or without a response (null). */
type Settle = (headers: Headers | null) => void;

/** Linear refuses a costlier query, so a call is charged this until it ends. */
export const MAX_QUERY_COST = 10_000;
/** What a call without an answer is taken to have cost. */
const NO_COST = 500;
/** When to ask again for room that calls still running may free. */
const RUNNING_RETRY_MS = 1_000;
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
      const fullAt = this.blocks.load(REFILL_KEY + organizationId) ?? now;
      bucket = {
        fullAt,
        dataUntil: 0,
        endpointUntil: new Map(),
        usage: this.savedPoints(organizationId, now),
        reportedAt: -Infinity,
        blockedUntil: this.blocks.load(BLOCK_KEY + organizationId) ?? 0,
      };
      this.buckets.set(organizationId, bucket);
    }
    return bucket;
  }

  /** Each saved slot as one charge at the slot's end, the latest its calls can have been. */
  private savedPoints(org: string, now: number): Charge[] {
    const charges: Charge[] = [];
    for (let slot = slotOf(now) - SLOTS + 1; slot <= slotOf(now); slot++) {
      const saved = this.blocks.load(`${POINTS_KEY}${org}:${slot % SLOTS}`) ?? 0;
      const points = saved - packSlot(slot, 0);
      // Anything else is another hour's slot.
      if (points <= 0 || points >= SLOT_SCALE) continue;
      charges.push({
        at: Math.min(now, (slot + 1) * SLOT_MS - 1),
        points,
        data: false,
        cost: "reported",
      });
    }
    return charges;
  }

  private savePoints(org: string, { usage }: Bucket, slot: number) {
    let points = 0;
    for (const charge of usage)
      if (slotOf(charge.at) === slot && charge.cost === "reported") points += charge.points;
    this.blocks.save(`${POINTS_KEY}${org}:${slot % SLOTS}`, packSlot(slot, points));
  }

  /** Spends the call's tokens and returns 0, or returns how many ms to wait before asking again. */
  take(
    organizationId: string,
    now: number,
    admission: Admission = {},
    behind = admission.stream ? STREAM_RESERVE : 0,
  ): number {
    const bucket = this.bucket(organizationId, now);
    if (now < bucket.blockedUntil) return bucket.blockedUntil - now;
    const cost = admission.tokens ?? 1;
    const needed = cost + behind;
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

  /** Drops what left the rolling hour and returns what is still in it, with or without guesses. */
  private spent({ usage }: Bucket, now: number, guesses = true) {
    while (usage[0] && usage[0].at + HOUR_MS <= now) usage.shift();
    let requests = 0;
    let points = 0;
    for (const charge of usage) {
      if (charge.data) requests++;
      if (guesses || charge.cost !== "guess") points += charge.points;
    }
    return { requests, points };
  }

  /** Worst-case foreground calls remaining in the rolling hour. This snapshot
   * spends no tokens and grants no admission. All calls still pass admitData. */
  dataHeadroom(org: string, now: number) {
    const bucket = this.bucket(org, now);
    if (Math.max(bucket.blockedUntil, bucket.dataUntil) > now) return 0;
    const { requests, points } = this.spent(bucket, now);
    const ceiling = DATA_LIMITS.foreground;
    return Math.max(
      0,
      Math.min(ceiling.requests - requests, Math.floor((ceiling.points - points) / MAX_QUERY_COST)),
    );
  }

  /** Admits a session call: its tokens, and room under SESSION_POINTS. A prepaid
   * call (`tokens: 0`) had both checked with the call that paid for it. */
  admitSession(org: string, now: number, admission: Admission = {}): number | Settle {
    const bucket = this.bucket(org, now);
    const cost = admission.tokens ?? 1;
    const kind = admission.stream ? "streamed" : "session";
    const points = SESSION_POINTS[kind] - cost * MAX_QUERY_COST;
    return (
      (cost > 0 && this.untilUnder(bucket, now, Infinity, points, false)) ||
      this.take(org, now, admission) ||
      this.charge(org, bucket, {
        at: now,
        points: MAX_QUERY_COST,
        data: false,
        cost: "running",
        endpoint: "agent",
        priority: kind,
      })
    );
  }

  /** Admits a data call at its place in DATA_LIMITS. */
  admitData(
    org: string,
    now: number,
    background: boolean,
    endpoint = "default",
    reserve?: Reserve,
  ): number | Settle {
    const bucket = this.bucket(org, now);
    let priority: keyof typeof DATA_LIMITS = background ? "background" : (reserve ?? "foreground");
    if (priority === "refresh") {
      const passed = bucket.usage.filter(
        (charge) => charge.priority === "refresh" && charge.at + REFRESH_WINDOW_MS > now,
      );
      if (passed.length >= REFRESH_CALLS) priority = "background";
    }
    const { behind, requests, points } = DATA_LIMITS[priority];
    const until = Math.max(bucket.dataUntil, bucket.endpointUntil.get(endpoint) ?? 0);
    if (until > now) return until - now;
    return (
      this.untilUnder(bucket, now, requests - 1, points - MAX_QUERY_COST) ||
      this.take(org, now, {}, behind) ||
      this.charge(org, bucket, {
        at: now,
        points: MAX_QUERY_COST,
        data: true,
        cost: "running",
        endpoint,
        priority,
      })
    );
  }

  /** How long until the rolling hour holds no more than this, 0 when it already does. */
  private untilUnder(
    bucket: Bucket,
    now: number,
    requests: number,
    points: number,
    guesses = true,
  ) {
    const spent = this.spent(bucket, now, guesses);
    const fits = () => spent.requests <= requests && spent.points <= points;
    if (fits()) return 0;
    // A running call holds the most it can cost for the seconds it runs, not for the hour.
    for (const charge of bucket.usage) if (charge.cost === "running") spent.points -= charge.points;
    if (fits()) return RUNNING_RETRY_MS;
    for (const charge of bucket.usage) {
      if (charge.data) spent.requests--;
      if (charge.cost !== "running" && (guesses || charge.cost !== "guess"))
        spent.points -= charge.points;
      if (fits()) return charge.at + HOUR_MS - now;
    }
    return HOUR_MS;
  }

  /** What spent the allowance, for the log: at most once a minute, else null. */
  spending(org: string, now: number): string | null {
    const bucket = this.bucket(org, now);
    if (now - bucket.reportedAt < 60_000) return null;
    bucket.reportedAt = now;
    const { points } = this.spent(bucket, now);
    const count = (since: number) => {
      const calls = new Map<string, number>();
      for (const { at, endpoint, priority } of bucket.usage) {
        if (!endpoint || at <= since) continue;
        const kind = `${endpoint}/${priority}`;
        calls.set(kind, (calls.get(kind) ?? 0) + 1);
      }
      const rows = [...calls].sort((a, b) => b[1] - a[1]);
      return rows.map(([kind, n]) => `${kind}=${n}`).join(" ") || "none";
    };
    const owed = Math.ceil(Math.max(0, bucket.fullAt - now) / TOKEN_MS);
    return `Linear allowance organizationId=${org} tokens=${BURST - owed}/${BURST} points=${points} lastMinute: ${count(now - 60_000)} lastHour: ${count(now - HOUR_MS)}`;
  }

  /** Charge the maximum query cost until the call ends. */
  private charge(org: string, bucket: Bucket, charge: Charge & { endpoint: string }): Settle {
    const { endpoint } = charge;
    bucket.usage.push(charge);
    const settle = (points: number, cost: Charge["cost"]) => {
      Object.assign(charge, { points, cost });
      this.savePoints(org, bucket, slotOf(charge.at));
    };
    let responded = false;
    return (headers: Headers | null) => {
      if (!headers) {
        if (!responded) settle(NO_COST, "guess");
        return;
      }
      responded = true;
      const actual = Number(headers.get("x-complexity"));
      if (actual > 0 && Number.isFinite(actual)) settle(actual, "reported");
      else settle(charge.data ? MAX_QUERY_COST : NO_COST, "guess");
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
