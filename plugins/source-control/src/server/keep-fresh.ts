/**
 * When the Changes list's sources are read: one background service, for as
 * long as the plugin runs, whether or not anyone has the Review page open.
 * Knows nothing about GitHub or git; it only decides which source is due.
 *
 * One loop reads every account's inbox, and one loop per host its checkouts,
 * each a read at a time, so no source ever has two readers. A source's next
 * read counts from its last attempt, or from its stored read after a reload.
 *
 * An open page shortens the wait, counted from its opening. Opening never
 * causes a read by itself, so the rows it draws do not move a moment later.
 */
import { Effect, FiberMap } from "effect";
import type { Placement, Problem } from "../core/change.ts";
import { accountTag } from "../core/ids.ts";
import { pauseEnd } from "../core/watch.ts";
import { checkoutId } from "./placement.ts";
import type { Share } from "./shared.ts";
import { notPlacedYet, type Store } from "./store.ts";

/** How often an account's inbox is read with no page open… */
export const INBOX_IDLE_MS = 2 * 60_000;
/** …and with one open. */
export const INBOX_OPEN_MS = 60_000;
/** The first wait after GitHub refused an inbox; an open page never waits longer. */
export const INBOX_BACKOFF_MS = 5 * 60_000;
/** Each further failure doubles the wait, up to this. */
export const INBOX_BACKOFF_MAX_MS = 30 * 60_000;
/** How often a checkout is read with no page open, besides at the end of each turn in it… */
export const CHECKOUT_IDLE_MS = 5 * 60_000;
/** …and with one open, when its change signals cover the time between. */
export const CHECKOUT_OPEN_MS = 60_000;
/** How often the signed-in accounts are asked for again, while there are some… */
export const PROBE_MS = 5 * 60_000;
/** …and while there are none, which reads nothing from GitHub. */
export const PROBE_EMPTY_MS = 2 * 60_000;
/** How soon a disconnected host is looked at again. The look asks bb, never the host. */
export const OFFLINE_MS = 30_000;
/**
 * The longest a loop sleeps before it looks at the clock again, so one that
 * slept through the machine's own sleep catches up at once.
 */
const LOOK_MS = 10_000;
/** The least time between two accounts' reads. */
const ACCOUNT_GAP_MS = 5_000;
/** The time a host rests between two checkouts with no page open, which spreads its reads out. */
const CHECKOUT_GAP_MS = 1_000;

/** What an inbox read found: whether it was refused, and until when GitHub asks to be left alone. */
export type InboxOutcome = { problem: Problem | null; pausedUntil: number | null };

export type Account = { login: string; hostId: string | null; site: string };

/** A source's last attempt, and how long it waits with no page open and with one. */
type Attempt = { at: number; idle: number; open: number; failures: number; notBefore: number };

/** How long an account waits after its `failures`th failure in a row. */
function backoff(problem: Problem, failures: number): number {
  // A failed call may be a moment's lost network; a refusal says to stay away.
  const first = problem.kind === "failed" ? INBOX_IDLE_MS : INBOX_BACKOFF_MS;
  return Math.min(first * 2 ** (failures - 1), INBOX_BACKOFF_MAX_MS);
}

/** The attempt as its outcome leaves it. A `retry` that fails leaves the wait as long as it was. */
function settled(
  at: number,
  before: number,
  { problem, pausedUntil }: InboxOutcome,
  retry = false,
): Attempt {
  // A refusal holds off a Retry too, for as long as an open page waits after it.
  const refused = problem?.kind === "rate-limited" ? at + INBOX_BACKOFF_MS : 0;
  const notBefore = Math.max(pauseEnd(pausedUntil, at) ?? 0, refused);
  if (!problem) return { at, idle: INBOX_IDLE_MS, open: INBOX_OPEN_MS, failures: 0, notBefore };
  if (problem.kind === "host-offline")
    return { at, idle: OFFLINE_MS, open: OFFLINE_MS, failures: before, notBefore };
  const failures = Math.max(1, before + Number(!retry));
  const idle = backoff(problem, failures);
  return { at, idle, open: Math.min(idle, INBOX_BACKOFF_MS), failures, notBefore };
}

export function createKeepFresh(deps: {
  store: Store;
  share: Share;
  /** Runs a Retry's work, unless `key` was tried again a moment ago. */
  again: (key: string, work: Effect.Effect<void>) => Effect.Effect<void>;
  now: () => number;
  /** The accounts known to be signed in, one entry per login. */
  accounts: () => readonly Account[];
  /** Whether bb has the host connected; asks bb, never the host. */
  connected: (hostId: string) => Effect.Effect<boolean>;
  /** Ask which accounts are signed in, on the server and each connected host with a checkout. */
  probe: Effect.Effect<unknown, unknown>;
  /** Ask the hosts that were away once they are back; asks bb about them, never one still away or failing. */
  probeAway: Effect.Effect<unknown, unknown>;
  /** Forget the machines bb removed, when they are due a look. */
  prune: Effect.Effect<unknown, unknown>;
  /** Read the account's inbox now; with `offline`, only record that its host is away. */
  readInbox: (login: string, offline: string | null) => Effect.Effect<InboxOutcome, unknown>;
  /** Read the checkout under the shared permits, unless it is slow and backing off. */
  readCheckout: (placement: Placement) => Effect.Effect<unknown, unknown>;
  /** When this lifetime last read the checkout, whatever it found: one with no branch stores no read. */
  readAt: (placement: Placement) => number | null;
  /** Place a thread bb has not placed yet. */
  place: (threadId: string) => Effect.Effect<unknown, unknown>;
}) {
  const { store, now } = deps;
  let pages = 0;
  /** When the page now open was opened; null with none open. */
  let openedAt: number | null = null;
  let startedAt = now();

  /** When a source is due: its idle wait after its last read, or sooner while a page is open. */
  const dueAt = ({ at, idle, open, notBefore }: Omit<Attempt, "failures">): number => {
    // A clock set back leaves a last read in the future: count from now.
    const last = Math.min(at, now());
    const due =
      openedAt === null ? last + idle : Math.min(last + idle, Math.max(last, openedAt) + open);
    return Math.max(due, notBefore);
  };

  /** Work whose failure is logged and leaves its loop running. */
  const logged = (what: string, work: Effect.Effect<unknown, unknown>) =>
    work.pipe(
      Effect.asVoid,
      Effect.catch((error) => Effect.logWarning(`${what} failed: ${String(error)}`)),
    );

  /** Reads whichever source is most overdue, one at a time, until interrupted. */
  const loop = <T>(options: {
    /** Runs before each look. */
    before?: Effect.Effect<void>;
    sources: () => readonly { item: T; due: number }[];
    /** Must move the source's due time on. */
    read: (item: T) => Effect.Effect<void>;
    gapMs: () => number;
  }) =>
    Effect.gen(function* () {
      while (true) {
        if (options.before) yield* options.before;
        let next: { item: T; due: number } | null = null;
        for (const each of options.sources()) if (!next || each.due < next.due) next = each;
        const wait = next ? next.due - now() : LOOK_MS;
        if (next && wait <= 0) {
          yield* options.read(next.item);
          yield* Effect.sleep(options.gapMs());
        } else yield* Effect.sleep(Math.min(Math.max(wait, 1), LOOK_MS));
      }
    });

  // ── Accounts ─────────────────────────────────────────────────────────

  const inboxes = new Map<string, Attempt>();
  const inboxAttempt = (login: string): Attempt => {
    const known = inboxes.get(login);
    if (known) return known;
    const { read, problem } = store.inbox(login);
    // Refused before a reload: the refusal still stands, whenever it was.
    if (problem?.kind === "rate-limited")
      return settled(startedAt, 0, { problem, pausedUntil: null });
    const at = read && !problem ? read.at : Number.NEGATIVE_INFINITY;
    return settled(at, 0, { problem: null, pausedUntil: null });
  };

  let probedAt = Number.NEGATIVE_INFINITY;
  const probeWhenDue = Effect.gen(function* () {
    const wait = deps.accounts().length > 0 ? PROBE_MS : PROBE_EMPTY_MS;
    if (now() - probedAt < wait) return;
    probedAt = now();
    yield* logged("Asking which GitHub accounts are signed in", deps.probe);
  });

  /** Reads the account now, the loop and a Retry sharing one read; a Retry waits out a rate limit. */
  const readAccount = ({ login, hostId, site }: Account, retry = false) =>
    deps.share(
      `inbox:${login}`,
      Effect.gen(function* () {
        const at = now();
        const known = inboxAttempt(login);
        if (retry && known.notBefore > at) return;
        // Counted before the read, so one that dies is not tried again at once.
        inboxes.set(login, { ...known, at });
        const offline = hostId !== null && !(yield* deps.connected(hostId)) ? site : null;
        yield* logged(
          `Reading ${login}'s pull requests`,
          deps
            .readInbox(login, offline)
            .pipe(
              Effect.tap((outcome) =>
                Effect.sync(() => inboxes.set(login, settled(at, known.failures, outcome, retry))),
              ),
            ),
        );
      }),
    );

  /** On its own, so a machine that is slow to answer holds up no account's read. */
  const awayLoop = Effect.forever(
    Effect.andThen(
      Effect.sleep(OFFLINE_MS),
      logged("Asking a machine that was away who is signed in", deps.probeAway),
    ),
  );

  const accountLoop = loop<Account>({
    before: probeWhenDue,
    sources: () => deps.accounts().map((item) => ({ item, due: dueAt(inboxAttempt(item.login)) })),
    read: (account) => readAccount(account),
    gapMs: () => ACCOUNT_GAP_MS,
  });

  // ── Checkouts ────────────────────────────────────────────────────────

  /** When each checkout was last tried here, by `checkoutId`. */
  const tried = new Map<string, number>();
  /** The checkout's next read counts from its last read by anyone, or its last try here. */
  const checkoutDue = (placement: Placement) => {
    const { read, problem } = store.local(placement.hostId, placement.path);
    // One with no branch keeps no read, so its answer counts by when it came. A read that failed,
    // as on a sleeping host, was no answer: the checkout stays due.
    const at = read?.at ?? (problem ? null : deps.readAt(placement));
    return dueAt({
      at: Math.max(
        tried.get(checkoutId(placement)) ?? Number.NEGATIVE_INFINITY,
        at ?? Number.NEGATIVE_INFINITY,
      ),
      idle: CHECKOUT_IDLE_MS,
      open: CHECKOUT_OPEN_MS,
      notBefore: 0,
    });
  };
  const readCheckout = (placement: Placement) =>
    Effect.suspend(() => {
      tried.set(checkoutId(placement), now());
      return logged(`Reading ${placement.path}`, deps.readCheckout(placement));
    });
  const hostLoop = (hostId: string) =>
    loop<Placement>({
      sources: () =>
        store
          .checkouts()
          .flatMap((item) => (item.hostId === hostId ? [{ item, due: checkoutDue(item) }] : [])),
      read: (placement) =>
        Effect.gen(function* () {
          // Left due, so a host that comes back is read as soon as it is seen.
          if (yield* deps.connected(hostId)) yield* readCheckout(placement);
          else yield* Effect.sleep(OFFLINE_MS);
        }),
      gapMs: () => (openedAt === null ? CHECKOUT_GAP_MS : 0),
    });

  /** Keeps one loop per host with a checkout. */
  const hostLoops = Effect.scoped(
    Effect.gen(function* () {
      const running = yield* FiberMap.make<string>();
      while (true) {
        yield* logged("Looking for removed machines", deps.prune);
        const checkouts = store.checkouts();
        const known = new Set(checkouts.map(checkoutId));
        for (const id of tried.keys()) if (!known.has(id)) tried.delete(id);
        const hosts = new Set(checkouts.map((each) => each.hostId));
        for (const [hostId] of running)
          if (!hosts.has(hostId)) yield* FiberMap.remove(running, hostId);
        for (const hostId of hosts)
          yield* FiberMap.run(running, hostId, hostLoop(hostId), { onlyIfMissing: true });
        yield* Effect.sleep(LOOK_MS);
      }
    }),
  );

  return {
    /** The service: runs until the plugin stops it. */
    run: Effect.suspend(() => {
      startedAt = now();
      return Effect.all([accountLoop, awayLoop, hostLoops], {
        concurrency: "unbounded",
        discard: true,
      });
    }),
    /** While a Review page is open. */
    watchPage: Effect.acquireUseRelease(
      Effect.sync(() => {
        pages += 1;
        openedAt ??= now();
      }),
      () => Effect.never,
      () =>
        Effect.sync(() => {
          pages -= 1;
          if (pages === 0) openedAt = null;
        }),
    ),
    pageOpen: () => openedAt !== null,
    /** The list's Retry on an account: its next read now, whatever its back-off; a rate limit still holds. */
    retryAccount: (login: string) =>
      deps.again(
        accountTag(login),
        Effect.suspend(() => {
          const account = deps.accounts().find((each) => each.login === login);
          return account ? readAccount(account, true) : Effect.void;
        }),
      ),
    /**
     * A thread's turn ended, which is when most checkouts change: read the
     * one it works in, placing the thread first when bb has not yet.
     */
    turnEnded: (threadId: string) =>
      Effect.gen(function* () {
        if (notPlacedYet(store.placement(threadId)))
          yield* logged(`Placing ${threadId}`, deps.place(threadId));
        const where = store.placement(threadId);
        if (where?.state !== "checkout") return;
        if (yield* deps.connected(where.placement.hostId)) yield* readCheckout(where.placement);
      }),
  };
}
