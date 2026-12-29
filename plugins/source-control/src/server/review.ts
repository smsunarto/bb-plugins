/**
 * The review page's reads, by what each part knows: the Changes nav's
 * sources (review-sources), the selected Change's header and rail
 * (review-change), and its files, patches and commits at one revision
 * (review-revision). Everything is keyed by ChangeKey, so a pull request
 * with no checkout anywhere opens the same way as one with three. The
 * sources are kept fresh whether or not the page is open (keep-fresh); an
 * open Change is read only while it is.
 */
import { changeTag, guideTag, hostTag, type ChangeKey } from "../core/ids.ts";
import {
  experimental_machineIconName as machineIconName,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { Placement } from "../core/change.ts";
import type { Viewer } from "../core/items.ts";
import { parseChangeKey } from "../core/review.ts";
import { createBatches } from "./batches.ts";
import { FORGE_ACTIVE_MS, type BeginForgeRead } from "./forge-read.ts";
import type { ForgeHost, ForgeSites } from "./forge-sites.ts";
import type { HostCalls } from "./host-calls.ts";
import { createKeepFresh } from "./keep-fresh.ts";
import type { LocalReads } from "./local-read.ts";
import { createReviewChange, localMatch } from "./review-change.ts";
import type { PathChanges } from "./path-changes.ts";
import { createPrImages } from "./pr-images.ts";
import { createReadAhead } from "./read-ahead.ts";
import { createReviewItems } from "./review-items.ts";
import { createRevisionReads } from "./review-revision.ts";
import { checkoutsOn, createReviewSources, rowsOf } from "./review-sources.ts";
import type { Share } from "./shared.ts";
import { createStackSummary } from "./stack-summary.ts";
import type { Store } from "./store.ts";
import type { WorktreeHost } from "./worktree-host.ts";

/** Try again reads a Change or an account at most this often. */
export const RETRY_MS = 5_000;

/**
 * Runs `work` for a Retry, at most once per `key` every RETRY_MS however often
 * it is pressed. bb is asked anew which machines are connected, so one that
 * just came back is not passed over.
 */
function createAgain(deps: { store: Store; local: LocalReads; now: () => number }) {
  /** When each Change or account was last tried again from the page. */
  const retried = new Map<string, number>();
  return (key: string, work: Effect.Effect<void>) =>
    Effect.suspend(() => {
      const now = deps.now();
      for (const [each, at] of retried) if (now - at >= RETRY_MS) retried.delete(each);
      if (retried.has(key)) return Effect.void;
      retried.set(key, now);
      for (const hostId of deps.store.hostIds()) deps.local.invalidateHost?.(hostId);
      return work;
    });
}

/**
 * While the Change is open: reads the pull requests of its stack that GitHub
 * never answered about, one at a time, so none is shown as having none.
 * Nothing else reads a branch that is in no inbox and has no thread.
 */
const readStack = (
  deps: { store: Store; invalidate: (tags: readonly string[]) => void },
  change: ReturnType<typeof createReviewChange>,
  key: ChangeKey,
) =>
  Effect.gen(function* () {
    while (true) {
      for (const { key: member } of localMatch(deps.store, key)?.stack ?? []) {
        if (member === key || parseChangeKey(member)?.kind !== "gh") continue;
        if (deps.store.forge(member).read || !change.forgeDue(member)) continue;
        yield* Effect.ignore(change.readForge(member));
        // The open Change's stack shows what the read found.
        deps.invalidate([changeTag(key)]);
      }
      yield* Effect.sleep(FORGE_ACTIVE_MS);
    }
  });

export function createReview(deps: {
  bb: BbPluginApi;
  store: Store;
  sites: ForgeSites;
  local: LocalReads;
  host: HostCalls;
  share: Share;
  invalidate: (tags: readonly string[]) => void;
  beginForgeRead: BeginForgeRead;
  /** Runs work no caller waits for. */
  fork: (work: Effect.Effect<void>) => void;
  now: () => number;
  deadlineMs: number;
  /** Threads working on the Change's branch. */
  threadsOnChange: (key: ChangeKey) => string[];
  worktreeHost: WorktreeHost;
  threadForgeHost: (threadId: string) => Effect.Effect<ForgeHost | null>;
  /** Branches named by their checkout's path, from a card's Open review. */
  paths: PathChanges;
  /** Whether a surface watches a thread on the checkout, so its reads must keep the host watching. */
  checkoutWatched: (placement: Placement) => boolean;
  /** Place a thread bb has not placed yet. */
  placeThread: (threadId: string) => Effect.Effect<unknown, unknown>;
}) {
  // A machine still being created is listed too, so only removed machines are missing.
  const hosts = Effect.tryPromise((signal) =>
    deps.bb.sdk.hosts.list({ includeCreating: true, signal }),
  ).pipe(Effect.timeout(deps.deadlineMs));
  const sources = createReviewSources({
    ...deps,
    knownHosts: hosts.pipe(Effect.map((list) => list.map((host) => host.id))),
    machineIcons: hosts.pipe(
      Effect.map((list) => new Map(list.map((host) => [host.id, machineIconName(host)]))),
    ),
  });
  const change = createReviewChange({
    ...deps,
    inboxRow: sources.inboxRow,
  });
  const readAhead = createReadAhead({
    store: deps.store,
    now: deps.now,
    due: change.forgeDue,
    readForge: change.readForge,
    share: deps.share,
  });
  const again = createAgain(deps);
  const fresh = createKeepFresh({
    store: deps.store,
    share: deps.share,
    again,
    now: deps.now,
    accounts: sources.accounts,
    connected: deps.local.connected,
    probe: sources.probe,
    probeAway: sources.probeAway,
    prune: sources.pruneWhenDue,
    readInbox: (login, offline) =>
      sources.readInbox(login, offline).pipe(
        Effect.tap(({ entries, gone, pausedUntil }) =>
          Effect.sync(() => {
            // Not waited for, so it holds up no other account's inbox.
            if (entries && pausedUntil === null)
              deps.fork(Effect.ignore(readAhead(login, entries, gone)));
          }),
        ),
      ),
    readCheckout: (placement) =>
      deps.local.withCheckoutPermit(
        Effect.suspend(() =>
          deps.local.readWhenDue(placement, {
            // With nobody looking, a watch would be armed only to lapse before the next read.
            unwatched: !fresh.pageOpen() && !deps.checkoutWatched(placement),
          }),
        ),
      ),
    readAt: deps.local.readAt,
    place: deps.placeThread,
  });
  let stackSummaryApi!: ReturnType<typeof createStackSummary>;
  const revision = createRevisionReads({
    ...deps,
    onSummaryReady: (key) => stackSummaryApi.invalidateForKey(key),
  });
  stackSummaryApi = createStackSummary({
    store: deps.store,
    paths: deps.paths,
    warmHostSummary: revision.warmHostSummary,
    invalidate: deps.invalidate,
    fork: deps.fork,
    now: deps.now,
  });
  // Stored with the repository once learned, so "You" survives a restart before GitHub is asked again.
  const viewer = (key: ChangeKey): Viewer | null => {
    const parsed = parseChangeKey(key);
    if (parsed?.kind !== "gh") return null;
    const repo = `${parsed.repo.owner}/${parsed.repo.name}`;
    const stored = deps.store.viewer(repo);
    const known = deps.sites.viewerOf(parsed.repo);
    if (known && known !== stored) deps.store.setViewer(repo, known);
    const login = known ?? stored;
    return login ? { login, avatarUrl: `https://github.com/${login}.png?size=48` } : null;
  };
  const items = createReviewItems({
    store: deps.store,
    sites: deps.sites,
    share: deps.share,
    detail: (key) => change.detail([key])[key]!,
    patches: revision.patches,
    placementsFor: revision.placementsFor,
    invalidate: deps.invalidate,
    fork: deps.fork,
    now: deps.now,
    batches: (key) => batches.batches(key),
    viewer,
  });
  const batches = createBatches({
    bb: deps.bb,
    store: deps.store,
    sites: deps.sites,
    share: deps.share,
    detail: (key) => change.detail([key])[key]!,
    items: items.items,
    placementsFor: revision.placementsFor,
    threadsOnChange: deps.threadsOnChange,
    runsAt: deps.paths.runsAt,
    worktreeHost: deps.worktreeHost,
    viewer: (key) => viewer(key)?.login ?? null,
    refreshForge: (key) => deps.fork(change.readForge(key)),
    invalidate: deps.invalidate,
    fork: deps.fork,
    now: deps.now,
  });
  const images = createPrImages({
    sites: deps.sites,
    share: deps.share,
    placementsFor: revision.placementsFor,
    pullRequest: (key) => deps.store.forge(key).read?.value ?? null,
    now: deps.now,
  });
  const refresh = (key: ChangeKey, { checkout = true }: { checkout?: boolean } = {}) =>
    Effect.all(
      [
        Effect.suspend(() => {
          if (!checkout) return Effect.void;
          const placement = localMatch(deps.store, key)?.placement;
          return placement ? deps.local.readCheckout(placement) : deps.paths.refresh(key);
        }),
        change.readForge(key),
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.ignore);
  /**
   * The listed and path Changes a checkout's read or its threads may have
   * moved. Its branches come from its last read, so the Changes a thread
   * leaving it unlists are told too.
   */
  const readersOf = (hostId: string, path: string) => ({
    placed: checkoutsOn(deps.store, hostId).some((each) => each.path === path),
    listed: rowsOf(deps.store, { hostId, path }).map((row) => row.key),
    named: deps.paths.keysAt(hostId, path),
  });
  const tell = (lists: readonly string[], listed: ChangeKey[], named: ChangeKey[]) => {
    const tags = [
      // The page's and the host's lists.
      ...lists,
      ...listed.map(changeTag),
      // A path Change's guide says whether a thread works there to write it.
      ...named.flatMap((key) => [changeTag(key), guideTag(key)]),
    ];
    if (tags.length > 0) deps.invalidate(tags);
  };
  return {
    items,
    /** The pull request text's GitHub images, for the `/pr-image` route. */
    images,
    batches,
    pageSources: sources.pageSources,
    inbox: sources.inbox,
    /** Keeps every source fresh, page or no page: the plugin's one background reader. */
    keepFresh: fresh.run,
    watchPage: fresh.watchPage,
    turnEnded: fresh.turnEnded,
    hostChanges: sources.hostChanges,
    retryHost: sources.retryHost,
    retrySignIns: sources.retrySignIns,
    retryAccount: fresh.retryAccount,
    checkoutHosts: sources.checkoutHosts,
    /** Whether a Review page is open, so any host's change signals bring a read. */
    isHostWatched: fresh.pageOpen,
    forgetHost: sources.forgetHost,
    detail: change.detail,
    stackSummary: stackSummaryApi.summary,
    prLinkDetail: change.prLinkDetail,
    /** Read the Change's pull request now, by its key alone: no checkout needed. */
    readForge: change.readForge,
    forgeDue: change.forgeDue,
    /**
     * Read the Change's checkout and pull request now, so a run starts at the
     * head they have rather than the last one stored; with `checkout: false`,
     * as for a run claimed right after its checkout's read, only the pull
     * request. Failures keep the stored read.
     */
    refresh,
    /** Try again from the page. Its stack's failed branches don't wait for `again`, or for GitHub. */
    retry: (key: ChangeKey) =>
      Effect.sync(() => stackSummaryApi.retry(key)).pipe(
        Effect.andThen(
          again(key, refresh(key).pipe(Effect.andThen(Effect.sync(() => items.settleAgain(key))))),
        ),
      ),
    /**
     * While the Change is open. A path Change reads its checkout, as no
     * listed checkout's watch covers it, and is told when another reader
     * first reads it.
     */
    watchChange: (key: ChangeKey) =>
      deps.paths.names(key)
        ? deps.paths.watch(key)
        : Effect.all([change.watchChange(key), readStack(deps, change, key)], {
            concurrency: "unbounded",
            discard: true,
          }),
    forgeAction: change.forgeAction,
    mergePolicy: change.mergePolicy,
    files: revision.files,
    patches: revision.patches,
    commits: revision.commits,
    /**
     * A checkout was read and changed: its host's list, its listed Changes
     * and the path Changes naming it read again, and their drafts and
     * findings move to a new head, which tells their reviews if anything moved.
     */
    checkoutRead(hostId: string, path: string) {
      const { placed, listed, named } = readersOf(hostId, path);
      // A checkout no thread works in joins no list: its branches are only its path Changes.
      const onList = placed ? listed : [];
      tell(placed ? [hostTag(hostId)] : [], onList, named);
      for (const key of [...onList, ...named]) items.settleIfBehind(key);
    },
    /**
     * bb started or stopped listing the checkout, as its first thread arrived
     * or its last left, with nothing read: its Changes say again whether bb
     * lists them, and a path review whether it links to the listed Change.
     * The page's and the host's lists hear at the move itself.
     */
    listingMoved(hostId: string, path: string) {
      const { listed, named } = readersOf(hostId, path);
      tell([], listed, named);
    },
  };
}
