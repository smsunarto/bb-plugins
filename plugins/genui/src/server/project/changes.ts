// The checkout behind Changes and Commits: the reply's own thread's, read
// through Source Control, never git. What a reply block first showed is kept
// (snapshots.ts), so an old reply keeps meaning what it meant.
import { Clock, Context, Effect, Layer } from "effect";
import {
  matchesPathFilter,
  MAX_COMMITS,
  THREAD_ID,
  type ChangedFile,
  type ChangesResult,
  type ChangesTarget,
  type ChangesView,
  type CommitsResult,
  type CommitsView,
  type FilePatch,
  type PatchesResult,
} from "../../core/components/project/project";
import {
  isSettingUp,
  SETTING_UP,
  workEnvironment,
} from "../../core/components/project/work-environment";
import { attempt, Bb } from "../bb";
import { PATCH_BATCH, SourceControl, type CheckoutAnswer, type CheckoutTarget } from "./checkout";
import { branchOf, changedFile, diffQuery, isRepositoryPath, problemFailure } from "./diff";
import { failWith, orFailure, refused } from "./failure";
import {
  bytes,
  fitChanges,
  PATCH_BYTES,
  SNAPSHOT_BYTES,
  snapshotKey,
  Snapshots,
} from "./snapshots";

/** Keep what is shown in this reply block (`blockKey`), or replace what was kept (`refresh`). */
export interface Keep {
  readonly blockKey: string;
  readonly refresh: boolean;
}

/** Most on-demand patches a snapshot asks BB for. */
const MAX_SNAPSHOT_PATCH_FILES = 200;

/** What Source Control read, or its reason as this component's own. */
const valueOf = <T>(answer: CheckoutAnswer<T>) =>
  answer.ok ? Effect.succeed(answer.value) : failWith(problemFailure(answer.problem));

export class ProjectChanges extends Context.Service<
  ProjectChanges,
  {
    readonly changes: (
      threadId: string,
      target: ChangesTarget,
      paths: readonly string[] | null,
      keep: Keep | null,
    ) => Effect.Effect<ChangesResult>;
    /** Patches of changed files Changes didn't get inline. */
    readonly patches: (
      threadId: string,
      target: ChangesTarget,
      paths: readonly string[],
    ) => Effect.Effect<PatchesResult>;
    readonly commits: (threadId: string, keep: Keep | null) => Effect.Effect<CommitsResult>;
  }
>()("genui/server/ProjectChanges") {
  static readonly layer = Layer.effect(
    ProjectChanges,
    Effect.gen(function* () {
      const { sdk } = yield* Bb;
      const sourceControl = yield* SourceControl;
      const snapshots = yield* Snapshots;

      /**
       * The thread's environment: a harness thread's first ready work
       * environment, since it has none of its own.
       */
      const environmentOf = Effect.fnUntraced(function* (threadId: string) {
        if (!THREAD_ID.test(threadId))
          return yield* refused("invalid", `"${threadId}" is not a thread id`);
        const thread = yield* attempt((signal) => sdk.threads.get({ threadId, signal })).pipe(
          Effect.catch(() => refused("not-found", "BB has no such thread")),
        );
        if (thread.deletedAt !== null)
          return yield* refused("not-found", "This thread was deleted");
        const { environmentId } = thread;
        if (environmentId !== null)
          return yield* attempt((signal) => sdk.environments.get({ environmentId, signal }));
        const working = yield* attempt((signal) => workEnvironment(sdk, thread, signal));
        switch (working.status) {
          case "found":
            return working.environment;
          case "pending":
            return yield* refused("pending", `${SETTING_UP}.`);
          case "none":
            return yield* refused("no-environment", "This thread has no environment");
          case "failed":
            return yield* refused(
              "unavailable",
              `BB couldn't read the environment this thread works in: ${working.message}`,
            );
        }
      });

      /** The thread's checkout measured against its merge-base branch: the environment's own, else the default branch. */
      const checkoutOf = Effect.fnUntraced(function* (threadId: string) {
        const environment = yield* environmentOf(threadId);
        // Until it is ready, bb doesn't say yet whether it is a git checkout.
        if (isSettingUp(environment.status)) return yield* refused("pending", `${SETTING_UP}.`);
        if (!environment.isGitRepo)
          return yield* refused("not-git", "This thread's environment isn't a git checkout");
        const workspace = yield* Effect.flatMap(
          sourceControl.status(
            environment.id,
            environment.mergeBaseBranch ?? environment.defaultBranch,
          ),
          valueOf,
        );
        if (workspace.state === "missing")
          return yield* refused("unavailable", "This thread's workspace folder is gone");
        if (workspace.state === "not-git")
          return yield* refused("not-git", "This thread's environment isn't a git checkout");
        const { base } = workspace;
        if (base === null)
          return yield* refused(
            "unavailable",
            "This checkout has no default branch to compare with",
          );
        return { environmentId: environment.id, base, workspace };
      });

      /** The diff query for a thread's target, with the environment it runs in. */
      const diffOf = Effect.fnUntraced(function* (threadId: string, target: ChangesTarget) {
        const { environmentId, base, workspace } = yield* checkoutOf(threadId);
        const { query, scope } = diffQuery(
          target,
          workspace.head,
          base,
          workspace.mergeBase?.commits ?? [],
        );
        const listed = yield* Effect.flatMap(sourceControl.files(environmentId, query), valueOf);
        return { environmentId, query, scope, listed };
      });

      /** On-demand patches for a snapshot, in file order, while they fit in `room` bytes. */
      const snapshotPatches = Effect.fnUntraced(function* (
        environmentId: string,
        query: CheckoutTarget,
        files: readonly ChangedFile[],
        room: number,
      ) {
        const wanted = files
          .filter((file) => file.diff === "on-demand" && isRepositoryPath(file.path))
          .slice(0, MAX_SNAPSHOT_PATCH_FILES);
        const found: FilePatch[] = [];
        let used = 0;
        // Patches with no room left count as read too, or one small gap would read every batch.
        let read = 0;
        for (let start = 0; start < wanted.length && read < room; start += PATCH_BATCH) {
          const answer = yield* sourceControl.patches(
            environmentId,
            query,
            wanted.slice(start, start + PATCH_BATCH),
          );
          if (!answer.ok) break;
          for (const patch of answer.value.patches) {
            const size = bytes(patch) + 1;
            if (size > PATCH_BYTES) continue;
            read += size;
            if (used + size > room) continue;
            found.push(patch);
            used += size;
          }
        }
        return found;
      });

      const liveChanges = Effect.fnUntraced(function* (
        threadId: string,
        target: ChangesTarget,
        filter: readonly string[] | null,
        keep: boolean,
      ) {
        const { environmentId, query, scope, listed } = yield* diffOf(threadId, target);
        const inline = new Set(listed.patches.map((patch) => patch.path));
        const files = listed.files
          .filter(
            ({ path, previousPath }) =>
              matchesPathFilter(path, filter) ||
              (previousPath !== null && matchesPathFilter(previousPath, filter)),
          )
          .map((file) => changedFile(file, inline.has(file.path)));
        const shown = new Set(files.map((file) => file.path));
        const patches = listed.patches.filter((patch) => shown.has(patch.path));
        const view: ChangesView = {
          ok: true,
          scope,
          files,
          totalFiles: listed.files.length,
          filter,
          listTruncated: listed.truncated,
          patches,
          livePatches: true,
          takenAt: yield* Clock.currentTimeMillis,
          stored: false,
        };
        if (!keep) return view;
        const room = SNAPSHOT_BYTES - bytes(fitChanges(view, patches));
        const more = yield* snapshotPatches(environmentId, query, files, room);
        return fitChanges(view, [...patches, ...more]);
      });

      const liveCommits = Effect.fnUntraced(function* (threadId: string, stored: boolean) {
        const { base, workspace } = yield* checkoutOf(threadId);
        const { head, mergeBase } = workspace;
        const branch = branchOf(head);
        // Source Control lists the branch's commits newest first, as Commits shows them.
        const commits = mergeBase?.commits ?? [];
        return {
          ok: true,
          branch,
          checkout: head.kind,
          head: head.kind === "unborn" ? null : head.sha.slice(0, 7),
          base,
          onBase: branch === base,
          ahead: mergeBase?.ahead ?? null,
          behind: mergeBase?.behind ?? null,
          commits: commits.slice(0, MAX_COMMITS).map(({ sha, subject, author, authoredAt }) => ({
            sha,
            shortSha: sha.slice(0, 7),
            subject,
            author,
            authoredAt,
          })),
          // Source Control lists at most MAX_COMMITS.
          commitsTruncated: commits.length >= MAX_COMMITS,
          takenAt: yield* Clock.currentTimeMillis,
          stored,
        } satisfies CommitsView;
      });

      const livePatches = Effect.fnUntraced(function* (
        threadId: string,
        target: ChangesTarget,
        paths: readonly string[],
      ) {
        if (paths.length === 0 || paths.length > PATCH_BATCH || !paths.every(isRepositoryPath))
          return yield* refused("invalid", "Those aren't paths of changed files");
        // A renamed file's patch needs its old path, which the file list knows.
        const { environmentId, query, listed } = yield* diffOf(threadId, target);
        const wanted = new Set(paths);
        const files = listed.files.filter((file) => wanted.has(file.path));
        if (files.length === 0) return { ok: true as const, patches: [] };
        const { patches } = yield* Effect.flatMap(
          sourceControl.patches(environmentId, query, files),
          valueOf,
        );
        return { ok: true as const, patches };
      });

      return ProjectChanges.of({
        changes: (threadId, target, paths, keep) =>
          // A commit never changes: nothing to keep.
          (keep === null || target.kind === "commit"
            ? liveChanges(threadId, target, paths, false)
            : snapshots.changes({
                key: snapshotKey(threadId, keep.blockKey, { kind: "changes", target, paths }),
                threadId,
                refresh: keep.refresh,
                live: liveChanges(threadId, target, paths, true),
              })
          ).pipe(orFailure("BB couldn't read the changes")),
        patches: (threadId, target, paths) =>
          livePatches(threadId, target, paths).pipe(orFailure("BB couldn't read the diff")),
        commits: (threadId, keep) =>
          (keep === null
            ? liveCommits(threadId, false)
            : snapshots.commits({
                key: snapshotKey(threadId, keep.blockKey, { kind: "commits" }),
                threadId,
                refresh: keep.refresh,
                live: liveCommits(threadId, true),
              })
          ).pipe(orFailure("BB couldn't read the commits")),
      });
    }),
  );
}
