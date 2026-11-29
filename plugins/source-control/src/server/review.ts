/**
 * The review page's reads, by what each part knows: the Changes nav's
 * sources (review-sources), the selected Change's header and rail
 * (review-change), and its files, patches and commits at one revision
 * (review-revision). Everything is keyed by ChangeKey, so a pull request
 * with no checkout anywhere opens the same way as one with three; nothing is
 * read once the page is hidden.
 */
import { changeTag, hostTag, type ChangeKey } from "../core/ids.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { Viewer } from "../core/items.ts";
import { parseChangeKey } from "../core/review.ts";
import { createBatches } from "./batches.ts";
import { FORGE_ACTIVE_MS, type BeginForgeRead } from "./forge-read.ts";
import type { ForgeHost, ForgeSites } from "./forge-sites.ts";
import type { HostCalls } from "./host-calls.ts";
import type { LocalReads } from "./local-read.ts";
import { createReviewChange, localMatch } from "./review-change.ts";
import type { PathChanges } from "./path-changes.ts";
import { createPrImages } from "./pr-images.ts";
import { createReviewItems } from "./review-items.ts";
import { createRevisionReads } from "./review-revision.ts";
import { checkoutsOn, createReviewSources, rowsOf } from "./review-sources.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";
import type { WorktreeHost } from "./worktree-host.ts";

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
}) {
  const sources = createReviewSources({
    ...deps,
    // A machine still being created is listed too, so only removed machines are missing.
    knownHosts: Effect.tryPromise((signal) =>
      deps.bb.sdk.hosts.list({ includeCreating: true, signal }),
    ).pipe(
      Effect.timeout(deps.deadlineMs),
      Effect.map((hosts) => hosts.map((host) => host.id)),
    ),
  });
  const change = createReviewChange({
    ...deps,
    inboxRow: sources.inboxRow,
  });
  const revision = createRevisionReads(deps);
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
    isPath: deps.paths.isPath,
    worktreeHost: deps.worktreeHost,
    viewer: (key) => viewer(key)?.login ?? null,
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
  return {
    items,
    /** The pull request text's GitHub images, for the `/pr-image` route. */
    images,
    batches,
    pageSources: sources.pageSources,
    inbox: sources.inbox,
    watchInbox: sources.watchInbox,
    hostChanges: sources.hostChanges,
    checkoutHosts: sources.checkoutHosts,
    watchHost: sources.watchHost,
    forgetHost: sources.forgetHost,
    detail: change.detail,
    prLinkDetail: change.prLinkDetail,
    /** Read the Change's pull request now, by its key alone: no checkout needed. */
    readForge: change.readForge,
    forgeDue: change.forgeDue,
    /**
     * Read the Change's checkout and pull request now, so a run starts at the
     * head they have rather than the last one stored. Failures keep the stored read.
     */
    refresh: (key: ChangeKey) =>
      Effect.all(
        [
          Effect.suspend(() => {
            const placement = localMatch(deps.store, key)?.placement;
            return placement ? deps.local.readCheckout(placement) : deps.paths.refresh(key);
          }),
          change.readForge(key),
        ],
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.ignore),
    /**
     * While the Change is open. A path Change reads its checkout every round,
     * as no listed checkout's watch covers it; a refresh announces what moved.
     */
    watchChange: (key: ChangeKey) =>
      deps.paths.isPath(key)
        ? Effect.forever(
            deps.paths.refresh(key).pipe(Effect.andThen(Effect.sleep(FORGE_ACTIVE_MS))),
          )
        : change.watchChange(key),
    forgeAction: change.forgeAction,
    mergePolicy: change.mergePolicy,
    files: revision.files,
    patches: revision.patches,
    commits: revision.commits,
    /** A checkout was read and changed: its host's list and its Changes' headers read again. */
    checkoutRead(hostId: string, path: string) {
      const placement = checkoutsOn(deps.store, hostId).find((each) => each.path === path);
      const rows = placement ? rowsOf(deps.store, placement) : [];
      deps.invalidate([hostTag(hostId), ...rows.map((row) => changeTag(row.key))]);
      for (const row of rows) items.settleIfBehind(row.key);
    },
  };
}

export type Review = ReturnType<typeof createReview>;
