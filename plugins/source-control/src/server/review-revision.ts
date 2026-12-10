/**
 * A Change's files, patches and commits at one revision: from the checkout's
 * host for a host revision, from the forge for a pull request's. Revisions
 * are immutable, so each list is read once and kept; patches for a forge
 * revision come out of its file list.
 */
import { Effect } from "effect";
import type { Commit, FilePatch, Problem } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import {
  parseChangeKey,
  type ChangeFile,
  type CommitsResult,
  type ForgeFile,
  type FilesResult,
  type ReviewRevision,
} from "../core/review.ts";
import { summarizeRevisionFiles } from "../core/stack-summary.ts";
import type { RangeAnswer, RangeRead } from "../contract/host.ts";
import type { ForgeSites } from "./forge-sites.ts";
import type { LocalReads } from "./local-read.ts";
import { failureProblem, type HostCalls } from "./host-calls.ts";
import { CHECKOUT_GONE, localMatch, moved } from "./review-change.ts";
import type { PathChanges } from "./path-changes.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";

/** File lists kept per revision, most recent first. */
const REVISION_CACHE = 24;

type HostRevision = ReviewRevision & { source: { kind: "host" } };
type ForgeRevision = ReviewRevision & { source: { kind: "forge" } };

const isHost = (revision: ReviewRevision): revision is HostRevision =>
  revision.source.kind === "host";
const isForge = (revision: ReviewRevision): revision is ForgeRevision =>
  revision.source.kind === "forge";

/** A small most-recently-used map. */
function lru<V>(limit: number) {
  const entries = new Map<string, V>();
  return {
    get(key: string): V | undefined {
      const value = entries.get(key);
      if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(key: string, value: V) {
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) entries.delete(entries.keys().next().value!);
    },
  };
}

const revisionId = (key: ChangeKey, revision: ReviewRevision) =>
  `${key}@${revision.base}..${revision.head}`;

/** GitHub sends no hunks for a binary file or one past its size limit: the patch says so. */
const forgePatch = (entry: ForgeFile): FilePatch =>
  entry.patch ?? {
    path: entry.file.path,
    kind: entry.file.kind,
    previousPath: entry.file.previousPath,
    patch: "",
    truncated: true,
  };

export function createRevisionReads(deps: {
  store: Store;
  sites: ForgeSites;
  host: HostCalls;
  local: LocalReads;
  share: Share;
  deadlineMs: number;
  paths: Pick<PathChanges, "placementFor">;
  onSummaryReady?: (key: ChangeKey) => void;
}) {
  const { store } = deps;
  const forgeFiles = lru<ForgeFile[]>(REVISION_CACHE);
  const hostFiles = lru<ChangeFile[]>(REVISION_CACHE);

  /** Hosts a forge read may go through: the Change's own checkout first, then the placement table's. */
  const placementsFor = (key: ChangeKey) => {
    const own = localMatch(store, key)?.placement;
    const all = store.checkouts();
    return own ? [own, ...all.filter((each) => each !== own)] : all;
  };

  /** A host read for the Change: in a listed checkout, or the path Change's own checkout. */
  const onHost = (key: ChangeKey, revision: HostRevision, read: RangeRead) =>
    Effect.gen(function* () {
      const { hostId, path } = revision.source;
      const placement =
        store.checkouts().find((each) => each.hostId === hostId && each.path === path) ??
        deps.paths.placementFor(key, revision.source);
      if (!placement) return yield* Effect.fail(moved(CHECKOUT_GONE));
      const answer = yield* deps.local
        .callHost(placement, deps.deadlineMs, (options) =>
          deps.host.range(
            hostId,
            { path, base: revision.base, head: revision.head, read },
            options,
          ),
        )
        .pipe(
          // A host that is gone, or too slow to answer, is so for the checkout's header
          // too: the review moves to the forge's copy until the checkout reads again.
          Effect.tapError((failure) =>
            failure.problem.kind === "host-offline" || failure.problem.kind === "host-slow"
              ? deps.local.unreachable(placement, failure)
              : Effect.void,
          ),
          Effect.mapError((failure) => failure.problem),
        );
      if (!answer.ok) return yield* Effect.fail(failureProblem(placement, answer.error));
      return answer.value as RangeAnswer;
    });

  /** The forge's files for the revision, once: only while the pull request is still at its head. */
  const forgeFilesAt = (key: ChangeKey, revision: ForgeRevision) =>
    Effect.suspend(() => {
      const id = revisionId(key, revision);
      const known = forgeFiles.get(id);
      if (known) return Effect.succeed(known);
      const parsed = parseChangeKey(key);
      if (parsed?.kind !== "gh") return Effect.fail(moved("This Change is not on GitHub."));
      const head = store.forge(key).read?.value?.headRefOid;
      if (head && head !== revision.head)
        return Effect.fail(moved("The pull request has a newer head. Open it again to read it."));
      return deps.share(
        `files:${id}`,
        deps.sites
          .repoRead(
            { kind: "files", repo: parsed.repo, number: revision.source.number },
            placementsFor(key),
          )
          .pipe(
            Effect.map((answer) => (answer.kind === "files" ? answer.files : [])),
            Effect.mapError((error) => error.problem),
            Effect.tap((files) =>
              Effect.sync(() => {
                forgeFiles.set(id, files);
                store.setRevisionSummary(
                  revision.base,
                  revision.head,
                  summarizeRevisionFiles(files.map((entry) => entry.file)),
                );
                deps.onSummaryReady?.(key);
              }),
            ),
          ),
      );
    });

  const hostFilesAt = (key: ChangeKey, revision: HostRevision) =>
    Effect.suspend(() => {
      const id = revisionId(key, revision);
      const known = hostFiles.get(id);
      if (known) return Effect.succeed(known);
      return deps.share(
        `files:${id}`,
        onHost(key, revision, { kind: "files" }).pipe(
          Effect.map((answer) => (answer.kind === "files" ? answer.files : [])),
          Effect.tap((files) =>
            Effect.sync(() => {
              hostFiles.set(id, files);
              store.setRevisionSummary(revision.base, revision.head, summarizeRevisionFiles(files));
              deps.onSummaryReady?.(key);
            }),
          ),
        ),
      );
    });

  const filesAt = (key: ChangeKey, revision: ReviewRevision) => {
    if (isHost(revision)) return hostFilesAt(key, revision);
    if (isForge(revision))
      return forgeFilesAt(key, revision).pipe(Effect.map((entries) => entries.map((e) => e.file)));
    return Effect.fail(moved("Unknown revision source."));
  };

  /** A rename's old path must be in the pathspec for git to pair it. */
  const hostPatches = (key: ChangeKey, revision: HostRevision, wanted: Set<string>) =>
    Effect.gen(function* () {
      const list = yield* hostFilesAt(key, revision);
      const previous = list.flatMap((file) =>
        wanted.has(file.path) && file.previousPath ? [file.previousPath] : [],
      );
      const answer = yield* onHost(key, revision, {
        kind: "patches",
        paths: [...wanted, ...previous],
      });
      return answer.kind === "patches" ? answer.files.filter((p) => wanted.has(p.path)) : [];
    });

  const commitsAt = (key: ChangeKey, revision: ReviewRevision) => {
    if (isHost(revision))
      return onHost(key, revision, { kind: "commits" }).pipe(
        Effect.map((answer): Commit[] => (answer.kind === "commits" ? answer.commits : [])),
      );
    const parsed = parseChangeKey(key);
    if (!isForge(revision) || parsed?.kind !== "gh")
      return Effect.fail(moved("This Change is not on GitHub."));
    return deps.sites
      .repoRead(
        { kind: "commits", repo: parsed.repo, number: revision.source.number },
        placementsFor(key),
      )
      .pipe(
        Effect.map((answer) => (answer.kind === "commits" ? answer.commits : [])),
        Effect.mapError((error) => error.problem),
      );
  };

  return {
    placementsFor,
    warmHostSummary: (key: ChangeKey, revision: HostRevision) =>
      hostFilesAt(key, revision).pipe(Effect.asVoid),
    files: (key: ChangeKey, revision: ReviewRevision) =>
      filesAt(key, revision).pipe(
        Effect.map((list): FilesResult => ({ ok: true, files: list, more: false })),
        Effect.catch((problem: Problem) => Effect.succeed<FilesResult>({ ok: false, problem })),
      ),
    patches: (key: ChangeKey, revision: ReviewRevision, paths: readonly string[]) => {
      const wanted = new Set(paths);
      const read: Effect.Effect<FilePatch[], Problem> = isForge(revision)
        ? forgeFilesAt(key, revision).pipe(
            Effect.map((entries) => entries.filter((e) => wanted.has(e.file.path)).map(forgePatch)),
          )
        : isHost(revision)
          ? hostPatches(key, revision, wanted)
          : Effect.fail(moved("Unknown revision source."));
      return read.pipe(
        Effect.map((list) => ({ ok: true as const, value: { files: list } })),
        Effect.catch((problem: Problem) => Effect.succeed({ ok: false as const, problem })),
      );
    },
    commits: (key: ChangeKey, revision: ReviewRevision) =>
      commitsAt(key, revision).pipe(
        Effect.map((list): CommitsResult => ({ ok: true, commits: list, more: false })),
        Effect.catch((problem: Problem) => Effect.succeed<CommitsResult>({ ok: false, problem })),
      ),
  };
}
