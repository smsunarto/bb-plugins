// Environments: the reply's thread's project's environments with the threads
// on each (one cheap read for the first paint), and per environment its git
// status and pull request (read on request, for the rows on screen). Only
// inside the thread's own project: an environment of another project answers
// "not found" like an unknown one.
import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import {
  byActivity,
  defaultEnvironments,
  ENVIRONMENT_ID,
  THREADS_PER_ENVIRONMENT,
  type EnvironmentDetail,
  type EnvironmentDetailResult,
  type EnvironmentInfo,
  type EnvironmentThread,
} from "../../core/components/manage/environments";
import { RUNNING, THREAD_ID, type EnvironmentsResult } from "../../core/components/project/project";
import { environmentPull, type ThreadStatus } from "../../core/components/project/sourceControl";
import { THREAD_CACHE } from "../../core/kit/lru";
import { attempt, Bb, type CallFailed } from "../bb";
import { recentReads } from "../shared";
import { latestEventAt } from "../bb-threads";
import { SourceControl } from "./checkout";
import {
  checkoutFailure,
  checkoutStatus,
  environmentInfo,
  environmentLife,
  environmentThread,
  unread,
  vanishedEnvironment,
  type EnvironmentEntry,
  type ThreadEntry,
} from "./environment-rows";
import { ProjectFailed, orFailure, refused } from "./failure";

/** Most threads of the project read for the list. */
export const MAX_PROJECT_THREADS = 1000;

/** Most environments read for the list: past any real project, so the read always ends. */
const MAX_PROJECT_ENVIRONMENTS = 10_000;

/** Rows per BB list read; BB plans to refuse a larger `limit` (bb#7932). */
const LIST_PAGE_SIZE = 500;

/** Most environments of live threads that BB no longer lists (destroyed) looked up one by one. */
const MAX_MISSING_ENVIRONMENTS = 20;

/** Environments whose detail the markdown fallback reads, and how many at once. */
const MARKDOWN_DETAILS = 12;
const DETAILS = { concurrency: 3 } as const;

/** Checkouts read at once for the app on one machine: a slow one holds back only its own. */
const READS_PER_HOST = 3;

/** How long a thread's project is reused before asking BB again. */
const PROJECT_CACHE_MS = 60_000;

/** Source Control's rows, or why it couldn't give them. */
type Statuses = Readonly<Record<string, ThreadStatus>> | string;

/** An environment's checkout, and the branch whose pull request is wanted (null: none of its own). */
interface CheckoutDetail {
  readonly checkout: EnvironmentDetail["checkout"];
  readonly branch: string | null;
}
const noBranch = (checkout: EnvironmentDetail["checkout"]): CheckoutDetail => ({
  checkout,
  branch: null,
});

const threadIdsOf = (info: EnvironmentInfo) => info.threads.map((thread) => thread.id);

/**
 * Reads the first `max` rows of a BB list, LIST_PAGE_SIZE at a time. The offset
 * advances by the rows each page returned; a short page ends the list, and the
 * page count is capped so a server that ignored `offset` still stops. `more`
 * is the server's word that the list reached `max` rows: the last page came
 * back full. A row a concurrent insert repeats across pages is kept once.
 */
const readPages = Effect.fnUntraced(function* <T extends { readonly id: string }>(
  max: number,
  page: (window: { limit: number; offset: number; signal: AbortSignal }) => Promise<readonly T[]>,
) {
  const read: T[] = [];
  let more = false;
  const pages = Math.ceil(max / LIST_PAGE_SIZE) + 2;
  for (let count = 0; count < pages && read.length < max; count += 1) {
    const limit = Math.min(LIST_PAGE_SIZE, max - read.length);
    const rows = yield* attempt((signal) => page({ limit, offset: read.length, signal }));
    read.push(...rows);
    more = rows.length === limit;
    if (!more) break;
  }
  return { rows: [...new Map(read.map((row) => [row.id, row])).values()], more };
});

export class ProjectEnvironments extends Context.Service<
  ProjectEnvironments,
  {
    /** The list with threads; `withDetails` also reads the detail of the environments the default view shows (markdown). */
    readonly environments: (
      threadId: string,
      withDetails: boolean,
    ) => Effect.Effect<EnvironmentsResult>;
    readonly environment: (
      threadId: string,
      environmentId: string,
    ) => Effect.Effect<EnvironmentDetailResult>;
  }
>()("genui/server/ProjectEnvironments") {
  static readonly layer = Layer.effect(
    ProjectEnvironments,
    Effect.gen(function* () {
      const { sdk } = yield* Bb;
      const sourceControl = yield* SourceControl;

      /** The thread's project and environment, or why there is none. */
      const ownThread = yield* recentReads<
        { readonly projectId: string; readonly environmentId: string | null },
        ProjectFailed
      >({
        name: "thread-project",
        ttlMs: PROJECT_CACHE_MS,
        max: THREAD_CACHE,
        read: Effect.fnUntraced(function* (threadId) {
          if (!THREAD_ID.test(threadId))
            return yield* refused("invalid", `"${threadId}" is not a thread id`);
          const thread = yield* attempt((signal) => sdk.threads.get({ threadId, signal })).pipe(
            Effect.catch(() => refused("not-found", "BB has no such thread")),
          );
          if (thread.deletedAt !== null)
            return yield* refused("not-found", "This thread was deleted");
          return { projectId: thread.projectId, environmentId: thread.environmentId };
        }),
      });

      const readCheckout = Effect.fnUntraced(function* (environment: EnvironmentEntry) {
        const { path } = environment;
        switch (environmentLife(environment)) {
          case "destroyed":
            return noBranch(unread("gone", "This environment was destroyed"));
          case "host-gone":
            return noBranch(unread("unavailable", "The machine it was on was removed"));
          // bb says whether it is a git checkout only once it is ready.
          case "creating":
            return noBranch(unread("unavailable", "BB is still creating this environment"));
        }
        if (!environment.isGitRepo) return noBranch(unread("not-git", "Not a git checkout"));
        const answer = yield* sourceControl.status(
          environment.id,
          environment.mergeBaseBranch ?? environment.defaultBranch,
        );
        if (!answer.ok) return noBranch(checkoutFailure(answer.problem, path));
        const status = answer.value;
        if (status.state === "missing")
          return noBranch(unread("missing", "Workspace folder is gone", path));
        if (status.state === "not-git") return noBranch(unread("not-git", "Not a git checkout"));
        if (status.base === null)
          return noBranch(unread("unavailable", "No default branch to compare with", path));
        const checkout = checkoutStatus(status, status.base);
        // Only a branch of its own has a pull request: not the default branch, its base, or a detached HEAD.
        const own =
          checkout.checkout === "branch" &&
          !checkout.onBase &&
          checkout.branch !== checkout.defaultBranch;
        return { checkout, branch: own ? checkout.branch : null };
      });
      const checkoutOf = (environment: EnvironmentEntry): Effect.Effect<CheckoutDetail> =>
        readCheckout(environment).pipe(
          Effect.catch(({ message }) =>
            Effect.succeed(
              noBranch(unread("unavailable", `BB couldn't read the checkout: ${message}`)),
            ),
          ),
        );

      /** Source Control's rows for the threads, in one read; or why it couldn't say. */
      const statusesOf = (threadIds: readonly string[]): Effect.Effect<Statuses> =>
        sourceControl
          .threadStatuses(threadIds)
          .pipe(
            Effect.catch(({ message }) =>
              Effect.succeed(`Source Control couldn't say: ${message}`),
            ),
          );

      const detailOf = (
        id: string,
        { checkout, branch }: CheckoutDetail,
        threadIds: readonly string[],
        statuses: Statuses,
      ): Effect.Effect<EnvironmentDetail> =>
        Effect.map(Clock.currentTimeMillis, (fetchedAt) => ({
          ok: true,
          id,
          checkout,
          pull:
            branch === null
              ? null
              : typeof statuses === "string"
                ? { ok: false, message: statuses }
                : environmentPull(threadIds, statuses, branch),
          threadIds: branch === null ? [] : threadIds,
          fetchedAt,
        }));

      /**
       * When the thread last did something. BB moves `updatedAt` when the thread
       * is read, so it isn't activity: the last time the thread asked for
       * attention (finished a turn, asked a question) is. A running thread's
       * latest event is newer.
       */
      const threadRow = (thread: ThreadEntry): Effect.Effect<EnvironmentThread> => {
        const settled = Math.max(thread.latestAttentionAt, thread.createdAt);
        return RUNNING[thread.runtime.displayStatus] && thread.archivedAt === null
          ? Effect.map(latestEventAt(sdk, thread.id), (at) =>
              environmentThread(thread, Math.max(settled, at)),
            )
          : Effect.succeed(environmentThread(thread, settled));
      };

      /**
       * BB doesn't list destroyed environments; one a live thread still points
       * at is shown, honestly.
       */
      const missingEnvironments = Effect.fnUntraced(function* (
        threads: readonly ThreadEntry[],
        listed: ReadonlyMap<string, EnvironmentEntry>,
        projectId: string,
      ) {
        const missing = new Map<string, ThreadEntry>();
        for (const thread of threads)
          if (
            thread.environmentId !== null &&
            thread.archivedAt === null &&
            !listed.has(thread.environmentId)
          )
            missing.set(thread.environmentId, thread);
        const found = yield* Effect.forEach(
          [...missing].slice(0, MAX_MISSING_ENVIRONMENTS),
          ([environmentId, thread]) =>
            attempt((signal) => sdk.environments.get({ environmentId, signal })).pipe(
              Effect.orElseSucceed((): EnvironmentEntry => vanishedEnvironment(thread)),
            ),
          DETAILS,
        );
        return found.filter((environment) => environment.projectId === projectId);
      });

      /** The project's environments and its first threads. */
      const readProject = Effect.fnUntraced(function* (projectId: string) {
        const [listed, threads] = yield* Effect.all(
          [
            readPages<EnvironmentEntry>(MAX_PROJECT_ENVIRONMENTS, (window) =>
              sdk.environments.list({ projectId, ...window }),
            ),
            // One past the cap: a full last page then proves the project has more.
            readPages<ThreadEntry>(MAX_PROJECT_THREADS + 1, (window) =>
              sdk.threads.list({ projectId, ...window }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        const placed = threads.rows
          .filter(
            (thread) =>
              thread.projectId === projectId &&
              thread.deletedAt === null &&
              thread.environmentId !== null,
          )
          .slice(0, MAX_PROJECT_THREADS);
        const environments = new Map(
          listed.rows
            .filter((environment) => environment.projectId === projectId)
            .map((environment) => [environment.id, environment]),
        );
        for (const environment of yield* missingEnvironments(placed, environments, projectId))
          environments.set(environment.id, environment);
        return { environments, threads: placed, threadsTruncated: threads.more };
      });

      /** The list with the detail of the environments the default view shows (markdown). */
      const withDetails = Effect.fnUntraced(function* (
        infos: readonly EnvironmentInfo[],
        environments: ReadonlyMap<string, EnvironmentEntry>,
      ) {
        const wanted = defaultEnvironments(infos).shown.slice(0, MARKDOWN_DETAILS);
        const reads = yield* Effect.forEach(
          wanted,
          (info) =>
            Effect.map(checkoutOf(environments.get(info.id) as EnvironmentEntry), (read) => ({
              info,
              read,
            })),
          DETAILS,
        );
        // One Source Control read for every environment with a branch of its own.
        const statuses = yield* statusesOf(
          reads.flatMap(({ info, read }) => (read.branch === null ? [] : threadIdsOf(info))),
        );
        const details = new Map(
          yield* Effect.forEach(reads, ({ info, read }) =>
            Effect.map(
              detailOf(info.id, read, threadIdsOf(info), statuses),
              (detail) => [info.id, detail] as const,
            ),
          ),
        );
        return infos.map((info): EnvironmentInfo => ({
          ...info,
          detail: details.get(info.id) ?? null,
        }));
      });

      const environments = Effect.fnUntraced(function* (threadId: string, detailed: boolean) {
        const own = yield* ownThread(threadId);
        const project = yield* readProject(own.projectId);
        const rows = yield* Effect.forEach(project.threads, threadRow, { concurrency: 8 });
        const byEnvironment = new Map<string | null | undefined, EnvironmentThread[]>();
        rows.forEach((row, index) => {
          const id = project.threads[index]?.environmentId;
          const on = byEnvironment.get(id);
          if (on === undefined) byEnvironment.set(id, [row]);
          else on.push(row);
        });
        const infos = [...project.environments.values()]
          .map((environment) =>
            environmentInfo(
              environment,
              byEnvironment.get(environment.id) ?? [],
              own.environmentId,
            ),
          )
          .sort(byActivity);
        const fetchedAt = yield* Clock.currentTimeMillis;
        return {
          ok: true as const,
          environments: detailed ? yield* withDetails(infos, project.environments) : infos,
          threadsTruncated: project.threadsTruncated,
          fetchedAt,
        };
      });

      const threadsOn = (environmentId: string): Effect.Effect<string[], CallFailed> =>
        Effect.map(
          attempt((signal) =>
            sdk.threads.list({ environmentId, limit: THREADS_PER_ENVIRONMENT, signal }),
          ),
          (threads) =>
            threads
              .filter(
                (thread) => thread.environmentId === environmentId && thread.deletedAt === null,
              )
              .map((thread) => thread.id),
        );

      const hosts = new Map<string | null, Semaphore.Semaphore>();
      const onHost = (hostId: string | null) => {
        const known = hosts.get(hostId) ?? Semaphore.makeUnsafe(READS_PER_HOST);
        hosts.set(hostId, known);
        return known.withPermit;
      };

      const environment = Effect.fnUntraced(function* (threadId: string, environmentId: string) {
        if (!ENVIRONMENT_ID.test(environmentId))
          return yield* refused("invalid", `"${environmentId}" is not an environment id`);
        const { projectId } = yield* ownThread(threadId);
        const found = yield* attempt((signal) =>
          sdk.environments.get({ environmentId, signal }),
        ).pipe(Effect.orElseSucceed(() => null));
        // Another project's environment is as invisible here as an unknown one.
        if (found === null || found.projectId !== projectId)
          return yield* refused("not-found", "No such environment in this project");
        const read = yield* onHost(found.hostId)(checkoutOf(found));
        if (read.branch === null) return yield* detailOf(environmentId, read, [], {});
        const threads = yield* Effect.match(threadsOn(environmentId), {
          onFailure: ({ message }) => ({
            ids: [],
            trouble: `BB couldn't list the environment's threads: ${message}`,
          }),
          onSuccess: (ids) => ({ ids, trouble: null }),
        });
        const statuses = threads.trouble ?? (yield* statusesOf(threads.ids));
        return yield* detailOf(environmentId, read, threads.ids, statuses);
      });

      return ProjectEnvironments.of({
        environments: (threadId, detailed) =>
          environments(threadId, detailed).pipe(orFailure("BB couldn't list the environments")),
        environment: (threadId, environmentId) =>
          environment(threadId, environmentId).pipe(
            orFailure("BB couldn't read the environment"),
            Effect.map((answer) => {
              if (answer.ok) return answer;
              const { ok, reason, message } = answer;
              const known = reason === "invalid" || reason === "not-found";
              return { ok, reason: known ? reason : "unavailable", message };
            }),
          ),
      });
    }),
  );
}
