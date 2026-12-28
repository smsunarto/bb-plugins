/**
 * Where GitHub is read from, and as whom. A forge site is the bb server, or
 * a checkout's host that has a signed-in `gh`; each site may hold several
 * accounts. A repository is read with the first account that can see it:
 * the server's accounts first, then the change's host's. The answer is
 * remembered per repository, so later reads make one call, and a write uses
 * only that remembered account, never another one.
 *
 * Sites are probed once and kept for five minutes; an explicit retry probes
 * again, so a user's read never has to fail first to discover a site.
 */
import { Effect, Schema } from "effect";
import {
  describeProblem,
  problemSchema,
  type ForgeRead,
  type ForgeResult,
  type Problem,
} from "../core/change.ts";
import type { ForgeAccount, HostFailure } from "../contract/host.ts";
import { runReviewRead, type ReviewAnswer, type ReviewRead } from "../forge/review.ts";
import { CONNECTED_LOOKUP_MS, FORGE_DEADLINE_MS } from "../core/deadlines.ts";
import type { Repo } from "../core/ids.ts";
import type { PageSources } from "../core/review.ts";
import { pauseEnd } from "../core/watch.ts";
import { mergeAt, type MergeWrite } from "../forge/merge.ts";
import {
  accountExec,
  GhError,
  readAccounts,
  readPullRequest,
  closeAt,
  setDraftAt,
  submitReviewAt,
  type CloseWrite,
  type DraftWrite,
  type ReviewSubmitted,
  type ReviewWrite,
  type Exec,
  type PullRequestQuery,
} from "../forge/github.ts";

import { boundedCache } from "./bounded-cache.ts";

export const SERVER_SITE_NAME = "the bb server";
const PROBE_TTL_MS = 5 * 60_000;
/** Failed or empty probes expire quickly so transient hiccups or fresh logins recover fast. */
export const NEGATIVE_PROBE_TTL_MS = 15_000;
/** Shared per-(host, login) pause after a GitHub rate-limit refusal when no reset time is given. */
export const RATE_LIMIT_COOLDOWN_MS = 60_000;
/** A merge may take GitHub longer than a read; past this its outcome is unknown. */
export const MERGE_DEADLINE_MS = 60_000;
const SEEN_MAX = 1_024;
const RATE_LIMIT_MAX = 256;

type Outcome<T> = { ok: true; value: T } | { ok: false; error: HostFailure };

/** A background read's answer and the login it ran as, or why there is none. */
export type SiteOutcome<T> =
  | { ok: true; value: T; login: string }
  | { ok: false; reason: "away" | "gone" | "rate-limited" | "failed"; message: string };

export type HostForge = {
  accounts(hostId: string, signal: AbortSignal): Promise<Outcome<{ accounts: string[] }>>;
  pullRequest(
    hostId: string,
    query: PullRequestQuery & { account: ForgeAccount },
    signal: AbortSignal,
  ): Promise<Outcome<ForgeRead>>;
  setDraft(
    hostId: string,
    write: DraftWrite & { account: ForgeAccount },
    signal: AbortSignal,
  ): Promise<Outcome<ForgeResult>>;
  close(
    hostId: string,
    write: CloseWrite & { account: ForgeAccount },
    signal: AbortSignal,
  ): Promise<Outcome<ForgeResult>>;
  merge(
    hostId: string,
    write: MergeWrite & { account: ForgeAccount },
    signal: AbortSignal,
  ): Promise<Outcome<ForgeResult>>;
  review(
    hostId: string,
    input: { read: ReviewRead; account: ForgeAccount },
    signal: AbortSignal,
  ): Promise<Outcome<ReviewAnswer>>;
  submitReview(
    hostId: string,
    write: ReviewWrite & { account: ForgeAccount },
    signal: AbortSignal,
  ): Promise<Outcome<ReviewSubmitted>>;
};

const problemValue = Schema.declare(
  (input: unknown): input is Problem => problemSchema.safeParse(input).success,
);

/** No site could answer; `problem` is what the forge facet shows. */
export class ForgeUnavailable extends Schema.TaggedError<ForgeUnavailable>()("ForgeUnavailable", {
  problem: problemValue,
}) {}

/** One site's refusal, before it becomes a problem: an account that cannot see the repository tries the next. */
class SiteRefused extends Schema.TaggedError<SiteRefused>()("SiteRefused", {
  code: Schema.String,
  message: Schema.String,
  site: Schema.String,
}) {}

/** A failure at a site as the problem the forge facet carries. */
export function forgeProblem(site: string, code: HostFailure["code"], message: string): Problem {
  switch (code) {
    case "gh-missing":
      return { kind: "tool-missing", tool: "gh", host: site, detail: message };
    case "unauthenticated":
      return { kind: "auth", site, detail: message };
    case "rate-limited":
      return { kind: "rate-limited", site, detail: message };
    default:
      return { kind: "failed", site, detail: message };
  }
}

const unavailable = (problem: Problem) => new ForgeUnavailable({ problem });
const refusedProblem = (refused: SiteRefused) =>
  forgeProblem(refused.site, refused.code as HostFailure["code"], refused.message);
const invisible = (code: string) => code === "not-found" || code === "forbidden";
/** The access can no longer read the repository; a timeout or rate limit says nothing about that. */
const accessLost = (code: string) =>
  invisible(code) || code === "unauthenticated" || code === "gh-missing";

/** Why no account signed the image: gone, refused, unreached, or unseen by all. */
function noImage(
  outcome: { gone: boolean; refusal: Problem | null; unreached: string | null; tried: number },
  placements: readonly Placement[],
): Effect.Effect<{ location: null; gone: boolean }, ForgeUnavailable> {
  if (outcome.gone) return Effect.succeed({ location: null, gone: true });
  if (outcome.refusal) return unavailable(outcome.refusal);
  if (outcome.unreached) return unavailable({ kind: "host-offline", host: outcome.unreached });
  if (outcome.tried === 0)
    return unavailable({ kind: "no-site", host: placements[0]?.hostName ?? SERVER_SITE_NAME });
  return Effect.succeed({ location: null, gone: false });
}

/** Where a call runs and as whom. `hostId` null: the bb server. */
type Access = { hostId: string | null; site: string; account: { login: string; active: boolean } };
type Probe = {
  accounts: string[];
  at: number;
  ok: boolean;
  /** Why the read failed. Null once it answered, "no gh there" included. */
  failure: string | null;
  ttlMs: number;
};
/** What a host that cannot be asked answers. */
const AWAY: Probe = { accounts: [], at: 0, ok: false, failure: null, ttlMs: 0 };
/** Why a sign-in read failed; null where there is no gh, which answers it: nobody is signed in. */
const failureOf = ({ code, message }: { code: string; message: string }) =>
  code === "gh-missing" ? null : message;
type ProbeSource = { accesses: Access[]; probeFailed: boolean };
/** A machine a forge read can run on: a checkout's host, with or without the checkout. */
export type ForgeHost = { hostId: string; hostName: string };
type Placement = ForgeHost;
/** A signed-in account and the site it is signed in on. */
export type SiteAccount = { login: string; active: boolean; hostId: string | null; site: string };

type AccountFailure = PageSources["accountFailures"][number];

type ForgeSitesDeps = {
  serverExec: Exec;
  host: HostForge;
  now: () => number;
  /** Whether bb has the host connected; asks bb, never the host. A sleeping host is asked nothing. */
  connected: (hostId: string, options?: { fresh: boolean }) => Effect.Effect<boolean>;
};

const repoName = (query: { repo: { owner: string; name: string } }) =>
  `${query.repo.owner}/${query.repo.name}`.toLowerCase();
const sameAccess = (a: Access, b: Access) =>
  a.hostId === b.hostId && a.account.login === b.account.login;

const ghRefused = (site: string, error: unknown) =>
  error instanceof GhError
    ? new SiteRefused({ code: error.code, message: error.message, site })
    : new SiteRefused({ code: "failed", message: String(error), site });

const withinDeadline = <A>(effect: Effect.Effect<A, ForgeUnavailable>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: FORGE_DEADLINE_MS,
      orElse: () =>
        Effect.fail(
          unavailable({
            kind: "failed",
            site: "GitHub",
            detail: `GitHub did not answer within ${FORGE_DEADLINE_MS / 1000} s.`,
          }),
        ),
    }),
  );

const uniqueHosts = (placements: readonly Placement[]) => [
  ...new Map(placements.map((each) => [each.hostId, each])).values(),
];

const toSiteAccount = (access: Access): SiteAccount => ({
  ...access.account,
  hostId: access.hostId,
  site: access.site,
});

/** A host's answer as a value, or the site's refusal. */
const hostAnswer = <T>(
  access: Access,
  call: (signal: AbortSignal) => Promise<Outcome<T>>,
  /** What a host that does not answer at all means to the caller. */
  unreachable: "failed" | "away" = "failed",
) =>
  Effect.tryPromise({
    try: call,
    catch: (error) =>
      new SiteRefused({ code: unreachable, message: String(error), site: access.site }),
  }).pipe(
    Effect.flatMap((answer) =>
      answer.ok
        ? Effect.succeed(answer.value)
        : Effect.fail(
            new SiteRefused({
              code: answer.error.code,
              message: answer.error.message,
              site: access.site,
            }),
          ),
    ),
  );

type AsAccount = ReturnType<typeof accountExec>;

/** A review read as the access's account, on the server or through its host. */
const reviewVia = (
  asAccount: AsAccount,
  host: HostForge,
  access: Access,
  read: ReviewRead,
  unreachable: "failed" | "away" = "failed",
) =>
  access.hostId === null
    ? Effect.tryPromise({
        try: (signal) =>
          runReviewRead(asAccount(access.account.login, access.account.active), read, signal),
        catch: (error) => ghRefused(access.site, error),
      })
    : hostAnswer(
        access,
        (signal) => host.review(access.hostId!, { read, account: access.account }, signal),
        unreachable,
      );

const TIMEOUT_MESSAGE = /timed? ?out|i\/o timeout|did not answer/i;

/** Why a background read failed, from the code its site refused with. */
function refusedReason(code: string, message = ""): BackgroundReason {
  if (code === "not-found") return "gone";
  if (code === "rate-limited") return "rate-limited";
  if (code === "failed" && TIMEOUT_MESSAGE.test(message)) return "away";
  if (code === "failed" || code === "forbidden") return "failed";
  return "away";
}

/** Why a background read with no account named failed, from the first-that-sees problem. */
function problemReason(
  problem: { kind: string; detail?: string },
  probeFailed = false,
): BackgroundReason {
  if (problem.kind === "rate-limited") return "rate-limited";
  if (problem.kind === "failed") {
    return problem.detail && TIMEOUT_MESSAGE.test(problem.detail) ? "away" : "failed";
  }
  if (
    problem.kind === "auth" &&
    problem.detail?.startsWith("No signed-in GitHub account can see")
  ) {
    return probeFailed ? "away" : "gone";
  }
  return "away";
}

type BackgroundReason = "away" | "gone" | "rate-limited" | "failed";

/** Posts a review as the access's account, on the server or through its host. */
const submitAt = (asAccount: AsAccount, host: HostForge, access: Access, write: ReviewWrite) =>
  access.hostId === null
    ? Effect.tryPromise({
        try: (signal) =>
          submitReviewAt(asAccount(access.account.login, access.account.active), write, signal),
        catch: (error) => ghRefused(access.site, error),
      })
    : hostAnswer(access, (signal) =>
        host.submitReview(access.hostId!, { ...write, account: access.account }, signal),
      );

/** A convergent state write: draft or ready, or close. */
type StateWrite = { op: "setDraft"; write: DraftWrite } | { op: "close"; write: CloseWrite };

/** Writes a pull request's state as the access's account, on the server or through its host. */
const writeAt = (asAccount: AsAccount, host: HostForge, access: Access, state: StateWrite) =>
  access.hostId === null
    ? Effect.tryPromise({
        try: (signal) => {
          const exec = asAccount(access.account.login, access.account.active);
          return state.op === "close"
            ? closeAt(exec, state.write, signal)
            : setDraftAt(exec, state.write, signal);
        },
        catch: (error) => ghRefused(access.site, error),
      })
    : hostAnswer(access, (signal) =>
        state.op === "close"
          ? host.close(access.hostId!, { ...state.write, account: access.account }, signal)
          : host.setDraft(access.hostId!, { ...state.write, account: access.account }, signal),
      );

/** Merges a pull request as the access's account, on the server or through its host. Never retried. */
const mergeVia = (asAccount: AsAccount, host: HostForge, access: Access, write: MergeWrite) =>
  access.hostId === null
    ? Effect.tryPromise({
        try: (signal) =>
          mergeAt(asAccount(access.account.login, access.account.active), write, signal),
        catch: (error) => ghRefused(access.site, error),
      })
    : hostAnswer(access, (signal) =>
        host.merge(access.hostId!, { ...write, account: access.account }, signal),
      );

/** Waits on a shared in-flight promise without aborting it when one waiter interrupts. */
function joinPromise<T>(promise: Promise<T>): Effect.Effect<T> {
  return Effect.callback<T>((resume) => {
    let active = true;
    void promise.then((value) => {
      if (active) resume(Effect.succeed(value));
      return undefined;
    });
    return Effect.sync(() => {
      active = false;
    });
  });
}

const toAccesses = (hostId: string | null, site: string, logins: readonly string[]): Access[] =>
  logins.map((login, index): Access => ({
    hostId,
    site,
    account: { login, active: index === 0 },
  }));

const mergeUnique = (lists: readonly Access[]): Access[] => {
  const byLogin = new Map<string, Access>();
  for (const access of lists)
    if (!byLogin.has(access.account.login)) byLogin.set(access.account.login, access);
  return [...byLogin.values()];
};

/**
 * The signed-in `gh` accounts on the server and on each host, probed at most
 * once per PROBE_TTL_MS on clean non-empty success, and per NEGATIVE_PROBE_TTL_MS
 * on empty or failed probes. Concurrent callers coalesce onto one probe. A
 * host that is away is not asked, and its known accounts stay listed.
 */
function createAccountProbes(deps: ForgeSitesDeps) {
  let server: Probe | null = null;
  const hosts = new Map<string, Probe>();
  let serverInflight: Promise<Probe> | null = null;
  const hostInflight = new Map<string, Promise<Probe>>();
  /** The sites that were asked and answered, failed or were away; null for the server. */
  const asked = new Set<string | null>();
  /** The hosts to look at again soon, and why their last read failed: null for one bb had disconnected. */
  const askAgain = new Map<string, string | null>();

  const fresh = (probe: Probe | null | undefined): probe is Probe =>
    !!probe && deps.now() - probe.at < probe.ttlMs;

  const probeServer = (): Promise<Probe> => {
    if (serverInflight) return serverInflight;
    const prior = server;
    const work = readAccounts(deps.serverExec, AbortSignal.timeout(FORGE_DEADLINE_MS))
      .then((accounts): Probe => ({
        accounts,
        at: deps.now(),
        ok: true,
        failure: null,
        ttlMs: accounts.length > 0 ? PROBE_TTL_MS : NEGATIVE_PROBE_TTL_MS,
      }))
      .catch((error: unknown): Probe => ({
        failure: error instanceof GhError ? failureOf(error) : "GitHub CLI did not answer.",
        // Retain last-known accounts briefly across transient failures rather than poisoning to [].
        accounts: prior && prior.accounts.length > 0 ? prior.accounts : [],
        at: deps.now(),
        ok: false,
        ttlMs: NEGATIVE_PROBE_TTL_MS,
      }))
      .then((result) => {
        if (serverInflight === work) {
          server = result;
          serverInflight = null;
        }
        asked.add(null);
        return result;
      });
    serverInflight = work;
    return work;
  };

  const probeHost = (hostId: string): Promise<Probe> => {
    const running = hostInflight.get(hostId);
    if (running) return running;
    const prior = hosts.get(hostId);
    const work = deps.host
      .accounts(hostId, AbortSignal.timeout(FORGE_DEADLINE_MS))
      .then((answer): { probe: Probe; cache: boolean } => {
        if (answer.ok) {
          const { accounts } = answer.value;
          return {
            cache: true,
            probe: {
              accounts,
              at: deps.now(),
              ok: true,
              failure: null,
              ttlMs: accounts.length > 0 ? PROBE_TTL_MS : NEGATIVE_PROBE_TTL_MS,
            },
          };
        }
        return {
          cache: true,
          probe: {
            accounts: prior && prior.accounts.length > 0 ? prior.accounts : [],
            at: deps.now(),
            ok: false,
            failure: failureOf(answer.error),
            ttlMs: NEGATIVE_PROBE_TTL_MS,
          },
        };
      })
      // An unreachable host's answer is not cached: ask again on the next read once it reconnects.
      .catch(() => ({ cache: false, probe: { ...AWAY, failure: "It did not answer." } }))
      .then(({ probe, cache }) => {
        if (hostInflight.get(hostId) === work) {
          if (cache) hosts.set(hostId, probe);
          if (probe.failure === null) askAgain.delete(hostId);
          else askAgain.set(hostId, probe.failure);
          hostInflight.delete(hostId);
        }
        asked.add(hostId);
        return probe;
      });
    hostInflight.set(hostId, work);
    return work;
  };

  const serverProbe = Effect.suspend(() =>
    fresh(server) ? Effect.succeed(server) : joinPromise(probeServer()),
  );

  const isConnected = (hostId: string, anew: boolean) =>
    deps.connected(hostId, { fresh: anew }).pipe(
      Effect.timeout(CONNECTED_LOOKUP_MS),
      Effect.orElseSucceed(() => true),
    );

  const hostProbe = (hostId: string) =>
    Effect.gen(function* () {
      const known = hosts.get(hostId);
      // Asked anew before a call to the host, so one that just came back is not passed over.
      if (!(yield* isConnected(hostId, !fresh(known)))) {
        asked.add(hostId);
        askAgain.set(hostId, null);
        return AWAY;
      }
      if (!fresh(known)) return yield* joinPromise(probeHost(hostId));
      if (known.failure === null) askAgain.delete(hostId);
      return known;
    });

  const serverSource: Effect.Effect<ProbeSource> = serverProbe.pipe(
    Effect.map((probe) => ({
      accesses: toAccesses(null, SERVER_SITE_NAME, probe.accounts),
      probeFailed: !probe.ok,
    })),
  );
  const hostSource = (placement: Placement): Effect.Effect<ProbeSource> =>
    hostProbe(placement.hostId).pipe(
      Effect.map((probe) => ({
        accesses: toAccesses(placement.hostId, placement.hostName, probe.accounts),
        probeFailed: !probe.ok,
      })),
    );

  const serverAccesses = serverSource.pipe(Effect.map((source) => source.accesses));
  const hostAccesses = (placement: Placement) =>
    hostSource(placement).pipe(Effect.map((source) => source.accesses));

  /** Cached accounts without waiting on any probe: server's (if cached), then each host's. */
  const cachedAccounts = (placements: readonly Placement[]): Access[] => {
    const all: Access[] = [];
    if (server) all.push(...toAccesses(null, SERVER_SITE_NAME, server.accounts));
    for (const placement of uniqueHosts(placements)) {
      const known = hosts.get(placement.hostId);
      if (!known) continue;
      all.push(...toAccesses(placement.hostId, placement.hostName, known.accounts));
    }
    return mergeUnique(all);
  };

  /**
   * Every account the page can read an inbox as: the server's, then those
   * already known on each host in `placements`. Never waits on a host.
   */
  const knownAccounts = (placements: readonly Placement[]) =>
    serverAccesses.pipe(
      Effect.map((serverList) => {
        const all = [...serverList];
        for (const placement of uniqueHosts(placements)) {
          const known = hosts.get(placement.hostId);
          // Past its time too: a login since gone is refused by the read itself.
          if (!known) continue;
          all.push(...toAccesses(placement.hostId, placement.hostName, known.accounts));
        }
        return mergeUnique(all);
      }),
    );

  /** Learn the accounts of the hosts not probed lately, three at a time; true when one was new. */
  const probeHosts = (placements: readonly Placement[]) =>
    Effect.gen(function* () {
      const stale = uniqueHosts(placements).filter((each) => !fresh(hosts.get(each.hostId)));
      if (stale.length === 0) return false;
      const found = yield* Effect.forEach(stale, (each) => hostProbe(each.hostId), {
        concurrency: 3,
      });
      return found.some((probe) => probe.accounts.length > 0);
    });

  /** Whether the server or a host has never been asked, so `cachedAccounts` may be missing some. */
  const accountsPending = (placements: readonly Placement[]): boolean =>
    !asked.has(null) || placements.some((each) => !asked.has(each.hostId));

  /** Refresh stale server and host probes in the background; `answered` runs after each one. */
  const probeSites = (placements: readonly Placement[], answered: Effect.Effect<void>) => {
    const staleHosts = uniqueHosts(placements).filter((each) => !fresh(hosts.get(each.hostId)));
    return Effect.all(
      [
        fresh(server) ? Effect.void : Effect.andThen(serverProbe, answered),
        Effect.forEach(staleHosts, (each) => Effect.andThen(hostProbe(each.hostId), answered), {
          concurrency: 3,
          discard: true,
        }),
      ],
      { concurrency: "unbounded", discard: true },
    );
  };

  /** The sites whose last read failed with no account known: `cachedAccounts` is then no full answer. */
  const accountFailures = (placements: readonly Placement[]): AccountFailure[] => {
    const failed: AccountFailure[] = [];
    const sites = [{ hostId: null, hostName: SERVER_SITE_NAME }, ...uniqueHosts(placements)];
    for (const { hostId, hostName: name } of sites) {
      const known = hostId === null ? server : hosts.get(hostId);
      const detail = hostId === null ? server?.failure : askAgain.get(hostId);
      if (detail && !known?.accounts.length)
        failed.push({ hostId, name, problem: { kind: "unavailable", detail } });
    }
    return failed;
  };

  /** Asks every site whose last read failed again now, however lately that was. */
  const retryFailed = (placements: readonly Placement[], answered: Effect.Effect<void>) => {
    for (const probe of [server, ...hosts.values()]) if (probe?.failure) probe.ttlMs = 0;
    return probeSites(placements, answered);
  };

  /**
   * Looks again at the hosts that were away or failed when last asked. One that was away is asked
   * once bb has it back. One that failed is not called: only whether it went away is noted.
   */
  const probeAway = (placements: readonly Placement[], answered: Effect.Effect<void>) =>
    Effect.forEach(
      uniqueHosts(placements).filter((each) => askAgain.has(each.hostId)),
      Effect.fnUntraced(function* ({ hostId }) {
        if (askAgain.get(hostId) === null) yield* hostProbe(hostId);
        else if (!(yield* isConnected(hostId, true))) askAgain.set(hostId, null);
        yield* answered;
      }),
      { concurrency: 3, discard: true },
    );

  return {
    serverAccesses,
    hostAccesses,
    serverSource,
    hostSource,
    cachedAccounts,
    knownAccounts,
    probeHosts,
    probeSites,
    probeAway,
    accountsPending,
    accountFailures,
    retryFailed,
    /** Whether the host answered its account probe cleanly lately; an unreachable one has not. */
    answered: (hostId: string) => {
      const known = hosts.get(hostId);
      return fresh(known) && known.ok;
    },
    /** Forget every probe, as an explicit retry does. */
    reset() {
      serverInflight = null;
      // Known until asked again: the page keeps listing them, a host's too while it is away.
      if (server) server.ttlMs = 0;
      for (const probe of hosts.values()) probe.ttlMs = 0;
      hostInflight.clear();
    },
  };
}

function expectReviewAnswer<K extends ReviewAnswer["kind"], T>(
  kind: K,
  pick: (answer: Extract<ReviewAnswer, { kind: K }>) => T,
) {
  return (answer: ReviewAnswer) =>
    answer.kind === kind
      ? Effect.succeed(pick(answer as Extract<ReviewAnswer, { kind: K }>))
      : Effect.fail(unavailable({ kind: "failed", site: "GitHub", detail: "Unexpected answer." }));
}

function buildReadSources(
  serverSource: Effect.Effect<ProbeSource>,
  hostSource: (host: ForgeHost) => Effect.Effect<ProbeSource>,
  placements: readonly Placement[],
  fallbackHost?: Effect.Effect<Placement | null>,
): Effect.Effect<ProbeSource>[] {
  const sources: Effect.Effect<ProbeSource>[] = [
    serverSource,
    ...uniqueHosts(placements).map(hostSource),
  ];
  if (fallbackHost) {
    sources.push(
      fallbackHost.pipe(
        Effect.flatMap((host) =>
          host ? hostSource(host) : Effect.succeed({ accesses: [], probeFailed: false }),
        ),
      ),
    );
  }
  return sources;
}

class FirstFailed extends Schema.TaggedError<FirstFailed>()("FirstFailed", {
  problem: problemValue,
  probeFailed: Schema.Boolean,
}) {}

/** Until when an answer asks to leave its account alone; only a watch and an inbox say. */
function askedPause(value: unknown): number | null | undefined {
  const answer = value as ReviewAnswer | ForgeRead | null | undefined;
  if (!answer || !("kind" in answer)) return null;
  if (answer.kind === "watch") return answer.read.pausedUntil;
  return answer.kind === "inbox" ? answer.pausedUntil : null;
}

function createRateLimitGuard(now: () => number) {
  const rateLimits = boundedCache<string, { until: number; message: string }>(RATE_LIMIT_MAX);
  const rateKey = (access: Access) =>
    `${access.hostId ?? "server"}\0${access.account.login.toLowerCase()}`;
  const noteRateLimited = (access: Access, until: number, message: string) => {
    const key = rateKey(access);
    const existing = rateLimits.get(key);
    const nextUntil = existing ? Math.max(existing.until, until) : until;
    rateLimits.set(key, { until: nextUntil, message });
  };
  const guarded = <T>(
    access: Access,
    run: Effect.Effect<T, SiteRefused>,
  ): Effect.Effect<T, SiteRefused> =>
    Effect.suspend(() => {
      const key = rateKey(access);
      const limited = rateLimits.get(key);
      if (limited) {
        if (now() < limited.until) {
          return Effect.fail(
            new SiteRefused({ code: "rate-limited", message: limited.message, site: access.site }),
          );
        }
        rateLimits.delete(key);
      }
      return run.pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            const until = pauseEnd(askedPause(value), now());
            if (until !== null)
              noteRateLimited(
                access,
                until,
                "GitHub GraphQL rate limit is low; waiting for reset.",
              );
          }),
        ),
        Effect.tapError((refused) =>
          Effect.sync(() => {
            if (refused.code === "rate-limited") {
              noteRateLimited(access, now() + RATE_LIMIT_COOLDOWN_MS, refused.message);
            }
          }),
        ),
      );
    });
  return { guarded };
}

function makeReadAt(
  asAccount: AsAccount,
  host: HostForge,
  guarded: <T>(access: Access, run: Effect.Effect<T, SiteRefused>) => Effect.Effect<T, SiteRefused>,
) {
  return (access: Access, query: PullRequestQuery) =>
    guarded(
      access,
      access.hostId === null
        ? Effect.tryPromise({
            try: (signal) =>
              readPullRequest(
                asAccount(access.account.login, access.account.active),
                query,
                signal,
              ),
            catch: (error) => ghRefused(access.site, error),
          })
        : hostAnswer(access, (signal) =>
            host.pullRequest(access.hostId!, { ...query, account: access.account }, signal),
          ),
    );
}

export function createForgeSites(deps: ForgeSitesDeps) {
  /** The access that last read each repository. */
  const seen = boundedCache<string, Access>(SEEN_MAX);
  const { guarded } = createRateLimitGuard(deps.now);
  const asAccount = accountExec(deps.serverExec, deps.now);
  const readAt = makeReadAt(asAccount, deps.host, guarded);
  const probes = createAccountProbes(deps);
  const {
    serverAccesses,
    hostAccesses,
    serverSource,
    hostSource,
    cachedAccounts,
    knownAccounts,
    probeHosts,
    probeSites,
    probeAway,
    accountsPending,
    accountFailures,
    retryFailed,
  } = probes;

  /** The account that read the repository: every write on it runs as that one, never another. */
  const writerFor = (query: PullRequestQuery, placements: readonly Placement[]) =>
    Effect.gen(function* () {
      const repo = repoName(query);
      if (!seen.has(repo)) yield* pullRequestVia(query, placements);
      const access = seen.get(repo);
      if (!access)
        return yield* unavailable({
          kind: "no-site",
          host: placements[0]?.hostName ?? SERVER_SITE_NAME,
        });
      return access;
    });

  /**
   * The first access that can see the repository: the one that read it last,
   * else each of `sources` in order. Accounts that cannot see it, are signed
   * out, or are rate-limited let remaining accounts/sites try before returning
   * the refusal; returns `{ value, access }` directly so callers never race
   * with `seen` eviction.
   */
  const firstThatSees = <T>(
    repo: string,
    sources: readonly Effect.Effect<ProbeSource>[],
    run: (access: Access) => Effect.Effect<T, SiteRefused>,
    nowhere: Problem,
    /** Whether the access that read the repository last may be tried first. */
    mayTry: (access: Access) => boolean = () => true,
  ) =>
    Effect.gen(function* () {
      const tried: Access[] = [];
      let deferred: SiteRefused | null = null;
      let anyProbeFailed = false;
      const deferRefusal = (refused: SiteRefused) => {
        if (!deferred || (deferred.code !== "rate-limited" && refused.code === "rate-limited")) {
          deferred = refused;
        }
      };
      const attempt = Effect.fnUntraced(function* (access: Access) {
        if (tried.some((done) => sameAccess(done, access))) return null;
        tried.push(access);
        const answer = yield* run(access).pipe(Effect.result);
        if (answer._tag === "Success") {
          const before = seen.get(repo);
          if (!before || !sameAccess(before, access))
            yield* Effect.logDebug(
              `Reading ${repo} as ${access.account.login} on ${access.site}` +
                (tried.length > 1 ? `; ${tried.length - 1} other account(s) cannot see it.` : "."),
            );
          seen.set(repo, access);
          return { value: answer.success, access };
        }
        const { code } = answer.failure;
        // Kept through transient refusals, so the next read tries the same account first.
        if (accessLost(code) && sameAccess(access, seen.get(repo) ?? access)) seen.delete(repo);
        if (invisible(code)) return null;
        if (code === "unauthenticated" || code === "rate-limited") {
          deferRefusal(answer.failure);
          return null;
        }
        return yield* new FirstFailed({
          problem: refusedProblem(answer.failure),
          probeFailed: anyProbeFailed,
        });
      });
      const last = seen.get(repo);
      if (last && mayTry(last) && (!last.hostId || (yield* deps.connected(last.hostId)))) {
        const read = yield* attempt(last);
        if (read) return read;
      }
      for (const source of sources) {
        const result = yield* source;
        if (result.probeFailed) anyProbeFailed = true;
        for (const access of result.accesses) {
          const read = yield* attempt(access);
          if (read) return read;
        }
      }
      if (deferred) {
        return yield* new FirstFailed({
          problem: refusedProblem(deferred),
          probeFailed: anyProbeFailed,
        });
      }
      if (tried.length === 0)
        return yield* new FirstFailed({ problem: nowhere, probeFailed: anyProbeFailed });
      return yield* new FirstFailed({
        problem: {
          kind: "auth",
          site: tried.at(-1)!.site,
          detail: `No signed-in GitHub account can see ${repo}.`,
        },
        probeFailed: anyProbeFailed,
      });
    });

  /**
   * The branch's pull request and checks: the account that read the
   * repository last, else each server account, else each of the host's,
   * until one can see it. The host is asked for accounts only then.
   */
  const pullRequest = (query: PullRequestQuery, placement: Placement | null) =>
    pullRequestVia(query, placement ? [placement] : []);

  /**
   * As `pullRequest`, trying each host in `placements` after the server: the
   * review page's reads by ChangeKey. `only` keeps the read to the server and
   * those hosts, even when another host read the repository last, so a
   * sleeping machine elsewhere cannot hold it up.
   */
  const pullRequestVia = (
    query: PullRequestQuery,
    placements: readonly Placement[],
    scope: "any" | "only" = "any",
    fallbackHost?: Effect.Effect<Placement | null>,
  ) =>
    withinDeadline(
      firstThatSees(
        repoName(query),
        buildReadSources(serverSource, hostSource, placements, fallbackHost),
        (access) => readAt(access, query),
        { kind: "no-site", host: placements[0]?.hostName ?? SERVER_SITE_NAME },
        (access) =>
          scope === "any" ||
          access.hostId === null ||
          placements.some((each) => each.hostId === access.hostId),
      ).pipe(
        Effect.map((found) => found.value),
        Effect.mapError((err) => unavailable(err.problem)),
      ),
    );

  const reviewAt = (access: Access, read: ReviewRead, unreachable: "failed" | "away" = "failed") =>
    guarded(access, reviewVia(asAccount, deps.host, access, read, unreachable));

  /**
   * A pull request's files or commits: the account that read the repository
   * last, else the server's accounts, else those of each host in
   * `placements`, so a server with no `gh` login reads through a host.
   */
  const repoRead = (
    read: ReviewRead & { repo: { owner: string; name: string } },
    placements: readonly Placement[],
  ) =>
    withinDeadline(
      firstThatSees(
        repoName(read),
        [serverSource, ...uniqueHosts(placements).map(hostSource)],
        (access) => reviewAt(access, read),
        { kind: "no-site", host: placements[0]?.hostName ?? SERVER_SITE_NAME },
      ).pipe(
        Effect.map((found) => found.value),
        Effect.mapError((err) => unavailable(err.problem)),
      ),
    );

  /**
   * Where a signed-in reader finds a pull request's image: the account that
   * read `alsoRepo` (the pull request's repository) or the image's own
   * repository first, then every other account, until one answers with a
   * location. No location when every account answered and none sees it, or
   * (`gone`) when one that reads the repository found no such file. Never
   * changes which account bb remembers for a repository: an image read is
   * not a repository read, and a fork's file may be visible to another account.
   */
  const imageRead = (
    read: Extract<ReviewRead, { kind: "image" }>,
    placements: readonly Placement[],
    alsoRepo?: { owner: string; name: string },
  ) =>
    withinDeadline(
      Effect.gen(function* () {
        const tried: Access[] = [];
        let refusal: Problem | null = null;
        let gone = false;
        const attempt = Effect.fnUntraced(function* (access: Access) {
          if (gone || tried.some((done) => sameAccess(done, access))) return null;
          tried.push(access);
          const answer = yield* reviewAt(access, read).pipe(Effect.result);
          if (answer._tag === "Success") {
            if (answer.success.kind !== "image") return null;
            if (answer.success.gone) gone = true;
            return answer.success.location;
          }
          if (!invisible(answer.failure.code)) refusal ??= refusedProblem(answer.failure);
          return null;
        });
        const remembered = [alsoRepo, read.repo].flatMap((repo) => {
          const access = repo ? seen.get(repoName({ repo })) : undefined;
          return access ? [access] : [];
        });
        let unreached: string | null = null;
        // The accounts that read the repository first, then the server's, then each host's.
        for (const source of [remembered, null, ...uniqueHosts(placements)]) {
          if (gone) break;
          const accesses = Array.isArray(source)
            ? source
            : yield* source ? hostAccesses(source) : serverAccesses;
          // A host that did not answer may hold the account that sees the image: not an answer.
          if (source && "hostId" in source && !probes.answered(source.hostId))
            unreached ??= source.hostName;
          for (const access of accesses) {
            const location = yield* attempt(access);
            if (location) return { location, gone: false };
          }
        }
        return yield* noImage({ gone, refusal, unreached, tried: tried.length }, placements);
      }),
    );

  /** One account's inbox, on the site it is signed in on, and until when its rate limit asks for a pause. */
  const inbox = (login: string, placements: readonly Placement[]) =>
    withinDeadline(
      Effect.gen(function* () {
        const access = (yield* knownAccounts(placements)).find(
          (each) => each.account.login === login,
        );
        if (!access)
          return yield* unavailable({
            kind: "auth",
            site: SERVER_SITE_NAME,
            detail: `${login} is not signed in to gh on the bb server or a checkout's host.`,
          });
        const answer = yield* reviewAt(access, { kind: "inbox" }).pipe(
          Effect.mapError((refused) => unavailable(refusedProblem(refused))),
        );
        return answer.kind === "inbox"
          ? { entries: answer.entries, pausedUntil: answer.pausedUntil ?? null }
          : { entries: [], pausedUntil: null };
      }),
    );

  /** Where `login` is signed in: the server first, then each host in `placements`, else `fallbackHost`. */
  const accessFor = (
    login: string,
    placements: readonly Placement[],
    fallbackHost?: Effect.Effect<Placement | null>,
  ) =>
    Effect.gen(function* () {
      const want = login.toLowerCase();
      const match = (accesses: Access[]) =>
        accesses.find((each) => each.account.login.toLowerCase() === want);
      const server = match(yield* serverAccesses);
      if (server) return server;
      for (const placement of uniqueHosts(placements)) {
        const found = match(yield* hostAccesses(placement));
        if (found) return found;
      }
      if (fallbackHost) {
        const host = yield* fallbackHost;
        if (host && !placements.some((each) => each.hostId === host.hostId)) {
          const found = match(yield* hostAccesses(host));
          if (found) return found;
        }
      }
      return null;
    });

  /**
   * A background read (a pull request watch, a landed check) as `login`, or
   * as the first account that sees `repo` when `login` is null. Never fails:
   * a site that is away, or a `gh` that is missing or signed out there, is
   * `away`, which a background job waits out; only GitHub saying the thing
   * is not there is `gone`.
   */
  const backgroundRead = (
    login: string | null,
    repo: { owner: string; name: string },
    read: ReviewRead,
    placements: readonly Placement[],
    scope: "any" | "only" = "any",
    // A thread PR link resolves its host only if no server account can read it.
    fallbackHost?: Effect.Effect<Placement | null>,
  ): Effect.Effect<SiteOutcome<ReviewAnswer>> =>
    Effect.gen(function* () {
      if (login === null) {
        const answer = yield* firstThatSees(
          repoName({ repo }),
          buildReadSources(serverSource, hostSource, placements, fallbackHost),
          (access) => reviewAt(access, read, "away"),
          { kind: "no-site", host: placements[0]?.hostName ?? SERVER_SITE_NAME },
          (access) =>
            scope === "any" ||
            access.hostId === null ||
            placements.some((each) => each.hostId === access.hostId),
        ).pipe(
          Effect.timeoutOrElse({
            duration: FORGE_DEADLINE_MS,
            orElse: () =>
              Effect.fail(
                new FirstFailed({
                  problem: {
                    kind: "failed",
                    site: "GitHub",
                    detail: `GitHub did not answer within ${FORGE_DEADLINE_MS / 1000} s.`,
                  },
                  probeFailed: true,
                }),
              ),
          }),
          Effect.result,
        );
        if (answer._tag === "Success") {
          return {
            ok: true as const,
            value: answer.success.value,
            login: answer.success.access.account.login,
          };
        }
        const { problem, probeFailed } = answer.failure;
        return {
          ok: false as const,
          reason: problemReason(problem, probeFailed),
          message: "detail" in problem ? problem.detail : describeProblem(problem),
        };
      }
      // Both finding the site for `login` and reading on it share one deadline.
      const answer = yield* Effect.gen(function* () {
        const access = yield* accessFor(login, placements, fallbackHost);
        if (!access) {
          return yield* new SiteRefused({
            code: "away",
            site: placements[0]?.hostName ?? SERVER_SITE_NAME,
            message: `${login} is not signed in to gh on the bb server${placements[0] ? ` or ${placements[0].hostName}` : ""} right now.`,
          });
        }
        // A host that does not answer is away: the job waits for it rather than ending.
        const value = yield* reviewAt(access, read, "away");
        return { value, login: access.account.login };
      }).pipe(
        Effect.timeoutOrElse({
          duration: FORGE_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              new SiteRefused({
                code: "away",
                message: "No answer in time.",
                site: placements[0]?.hostName ?? SERVER_SITE_NAME,
              }),
            ),
        }),
        Effect.result,
      );
      if (answer._tag === "Success")
        return { ok: true as const, value: answer.success.value, login: answer.success.login };
      const { code, message } = answer.failure;
      return { ok: false as const, reason: refusedReason(code, message), message };
    });

  /**
   * A state write as the account that read the repository: a write never
   * falls back to another account. Reads first when none has read it yet.
   */
  const stateWrite = (state: StateWrite, placement: Placement | null) =>
    withinDeadline(
      Effect.gen(function* () {
        const repo = repoName(state.write);
        if (!seen.has(repo)) yield* pullRequest(state.write, placement);
        const access = seen.get(repo);
        if (!access)
          return yield* unavailable({
            kind: "no-site",
            host: placement?.hostName ?? SERVER_SITE_NAME,
          });
        return yield* guarded(access, writeAt(asAccount, deps.host, access, state)).pipe(
          Effect.mapError((refused) => unavailable(refusedProblem(refused))),
        );
      }),
    ).pipe(
      Effect.catchTag("ForgeUnavailable", (error) =>
        Effect.succeed<ForgeResult>({ status: "failed", problem: error.problem }),
      ),
    );

  return {
    /** Accounts already cached on the server and hosts, without waiting on any probe. */
    cachedAccounts: (placements: readonly Placement[]) =>
      cachedAccounts(placements).map(toSiteAccount),
    /** Accounts the page can read an inbox as, without waiting on a host. */
    knownAccounts: (placements: readonly Placement[]) =>
      knownAccounts(placements).pipe(Effect.map((accesses) => accesses.map(toSiteAccount))),
    probeHosts,
    probeSites,
    probeAway,
    accountsPending,
    accountFailures,
    retryFailed,
    inbox,
    repoRead,
    imageRead,
    backgroundRead,
    /** Forget every probe, as an explicit retry does. */
    reprobe: probes.reset,
    pullRequest,
    pullRequestVia,
    /** The login the repository was last read as, if any: who "You" is on its pull requests. */
    viewerOf: (repo: { owner: string; name: string }): string | null =>
      seen.get(`${repo.owner}/${repo.name}`.toLowerCase())?.account.login ?? null,
    /**
     * Posts one review as the account that read the repository, through the
     * site it is signed in on. A refusal is a ForgeUnavailable with its problem.
     */
    submitReview: (write: ReviewWrite, placements: readonly Placement[]) =>
      withinDeadline(
        Effect.gen(function* () {
          const access = yield* writerFor(write, placements);
          return yield* guarded(access, submitAt(asAccount, deps.host, access, write)).pipe(
            Effect.mapError((refused) => unavailable(refusedProblem(refused))),
          );
        }),
      ),
    /** Marks the pull request draft or ready. */
    setDraft: (write: DraftWrite, placement: Placement | null) =>
      stateWrite({ op: "setDraft", write }, placement),
    /** Closes the pull request without merging. */
    close: (write: CloseWrite, placement: Placement | null) =>
      stateWrite({ op: "close", write }, placement),
    /**
     * What merging the pull request needs, read as the account that read the
     * repository (so the permission is the merging account's own).
     */
    mergePolicy: (target: { repo: Repo; number: number }, placements: readonly Placement[]) =>
      repoRead({ kind: "mergePolicy", ...target }, placements).pipe(
        Effect.flatMap(expectReviewAnswer("mergePolicy", (answer) => answer.policy)),
      ),
    /** The end of failed Actions jobs' logs, each one's tail or why it is missing. */
    jobLogs: (target: { repo: Repo; jobIds: number[] }, placements: readonly Placement[]) =>
      repoRead({ kind: "jobLogs", ...target }, placements).pipe(
        Effect.flatMap(expectReviewAnswer("jobLogs", (answer) => answer.logs)),
      ),
    /**
     * Merges the pull request as the account that read the repository, only
     * while it is still at the head and base the reader saw. Never retried; a
     * missing answer is reported as unknown so the reader looks again.
     */
    merge: (write: MergeWrite, placements: readonly Placement[]) =>
      Effect.gen(function* () {
        const repo = repoName(write);
        if (!seen.has(repo))
          yield* repoRead(
            { kind: "mergePolicy", repo: write.repo, number: write.number },
            placements,
          );
        const access = seen.get(repo);
        if (!access)
          return yield* unavailable({
            kind: "no-site",
            host: placements[0]?.hostName ?? SERVER_SITE_NAME,
          });
        return yield* guarded(access, mergeVia(asAccount, deps.host, access, write)).pipe(
          Effect.mapError((refused) => unavailable(refusedProblem(refused))),
          Effect.timeoutOrElse({
            duration: MERGE_DEADLINE_MS,
            orElse: () =>
              Effect.fail(
                unavailable({
                  kind: "failed",
                  site: "GitHub",
                  detail: `GitHub did not answer within ${MERGE_DEADLINE_MS / 1000} s. The pull request may have merged; refresh to see.`,
                }),
              ),
          }),
        );
      }).pipe(
        Effect.catchTag("ForgeUnavailable", (error) =>
          Effect.succeed<ForgeResult>({ status: "failed", problem: error.problem }),
        ),
      ),
  };
}

export type ForgeSites = ReturnType<typeof createForgeSites>;
