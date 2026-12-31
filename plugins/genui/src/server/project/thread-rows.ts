// The threads behind Threads: the calling thread's subthreads, or the ones a
// reply names, in any project. A parent often spawns its workers in other
// projects, and BB gives every client of this server every project's threads
// (the CLI and BB's own sidebar included), so a project fence would hide
// nothing: a thread in another project carries that project's name, for a
// label. Deleted threads are "not found"; the subthread list leaves out hidden
// ones as BB's list does.
import { Clock, Context, Effect, Fiber, Layer } from "effect";
import {
  RUNNING,
  THREAD_ID,
  type ThreadDisplayStatus,
  type ThreadInfo,
  type ThreadsResult,
  type ThreadsView,
} from "../../core/components/project/project";
import {
  lastMessage,
  pendingAsk,
  workersByParent,
  type LastMessage,
} from "../../core/components/project/thread-activity";
import { LruMap, THREAD_CACHE } from "../../core/kit/lru";
import { attempt, Bb } from "../bb";
import { recentReads } from "../shared";
import { latestEventAt } from "../bb-threads";
import { orFailure, refused } from "./failure";

/** Most subthreads a Threads list reads. */
export const MAX_SUBTHREADS = 200;

/** How long provider names, project names and thread models are reused before asking BB again. */
const CACHE_MS = 60_000;

/** Most threads read at once: a long list otherwise opens hundreds of reads in one go. */
const READS = { concurrency: 8 } as const;
/** threads.list accepts at most 200 explicit IDs. */
const THREAD_ID_BATCH = 200;

/** Most threads whose latest message is kept between reads. */
const MESSAGE_CACHE = 500;

interface ThreadFields {
  readonly id: string;
  readonly projectId: string;
  readonly title: string | null;
  readonly titleFallback: string | null;
  readonly runtime: { readonly displayStatus: ThreadDisplayStatus };
  readonly archivedAt: number | null;
  readonly providerId: string;
  readonly updatedAt: number;
  /** threads.list says it; threads.get doesn't, so a named thread's interactions are always read. */
  readonly hasPendingInteraction?: boolean;
}

interface Provider {
  readonly name: string;
  readonly logoUrl: string | null;
}

export class ProjectThreads extends Context.Service<
  ProjectThreads,
  {
    /** The threads named by `ids`, or with null the subthreads of `threadId`. */
    readonly threads: (
      threadId: string,
      ids: readonly string[] | null,
    ) => Effect.Effect<ThreadsResult>;
  }
>()("genui/server/ProjectThreads") {
  static readonly layer = Layer.effect(
    ProjectThreads,
    Effect.gen(function* () {
      const { sdk } = yield* Bb;

      const providers = yield* recentReads<ReadonlyMap<string, Provider>, never>({
        name: "providers",
        ttlMs: CACHE_MS,
        max: 1,
        read: () =>
          attempt(() => sdk.providers.list()).pipe(
            Effect.map(
              (list) =>
                new Map(
                  list.map(({ id, displayName, logoUrl }) => [
                    id,
                    { name: displayName, logoUrl: logoUrl ?? null },
                  ]),
                ),
            ),
            Effect.orElseSucceed(() => new Map<string, Provider>()),
          ),
      });
      const projectName = yield* recentReads<string | null, never>({
        name: "project-name",
        ttlMs: CACHE_MS,
        max: THREAD_CACHE,
        read: (projectId, last) =>
          attempt((signal) => sdk.projects.get({ projectId, signal })).pipe(
            Effect.map((project) => project.name.trim() || null),
            // A failed read keeps the name read before.
            Effect.orElseSucceed(() => last ?? null),
          ),
      });
      const threadModel = yield* recentReads<Pick<ThreadInfo, "model" | "reasoning">, never>({
        name: "thread-model",
        ttlMs: CACHE_MS,
        max: THREAD_CACHE,
        read: (threadId) =>
          attempt((signal) => sdk.threads.defaultExecutionOptions({ threadId, signal })).pipe(
            Effect.map((options) => {
              const reasoning = options?.reasoningLevel;
              return {
                model: options?.model || null,
                reasoning: reasoning === undefined || reasoning === "none" ? null : reasoning,
              };
            }),
            Effect.orElseSucceed(() => ({ model: null, reasoning: null })),
          ),
      });

      /**
       * Each thread's latest assistant message, read again only once the thread
       * has done something since (`stamp`: its last activity). A failed read
       * keeps what was read before.
       */
      const messages = new LruMap<string, { stamp: number; message: LastMessage | null }>(
        MESSAGE_CACHE,
      );
      const latestMessage = Effect.fnUntraced(function* (threadId: string, stamp: number) {
        const held = messages.get(threadId);
        if (held !== undefined && held.stamp === stamp) return held.message;
        return yield* Effect.match(
          attempt((signal) => sdk.threads.output({ threadId, signal })),
          {
            onFailure: () => held?.message ?? null,
            onSuccess: ({ output }) => {
              const message = lastMessage(output);
              messages.set(threadId, { stamp, message });
              return message;
            },
          },
        );
      });

      /**
       * How many threads BB runs under each parent (hidden workflow steps
       * included). One listRunning call; a running thread's parent is read once
       * and kept while it runs.
       */
      const runningParents = new Map<string, string | null>();
      const readParents = Effect.fnUntraced(function* (threadIds: readonly string[]) {
        const rows = yield* attempt((signal) =>
          sdk.threads.list({
            threadIds: [...threadIds],
            includeHidden: true,
            limit: threadIds.length,
            signal,
          }),
        ).pipe(Effect.orElseSucceed(() => []));
        const asked = new Set(threadIds);
        for (const row of rows)
          if (asked.has(row.id)) runningParents.set(row.id, row.parentThreadId);
        // Read alone what the list couldn't return (an older host has no ID
        // filter). A failed lookup is never kept.
        yield* Effect.forEach(
          threadIds.filter((id) => !runningParents.has(id)),
          (threadId) =>
            attempt((signal) => sdk.threads.get({ threadId, signal })).pipe(
              Effect.map((thread) => void runningParents.set(threadId, thread.parentThreadId)),
              Effect.ignore,
            ),
          { ...READS, discard: true },
        );
      });
      const runningWorkers = Effect.gen(function* () {
        const running = yield* attempt((signal) => sdk.threads.listRunning({ signal })).pipe(
          Effect.orElseSucceed(() => []),
        );
        const ids = new Set(running.map((thread) => thread.id));
        for (const id of runningParents.keys()) if (!ids.has(id)) runningParents.delete(id);
        const missing = [...ids].filter((id) => !runningParents.has(id));
        for (let at = 0; at < missing.length; at += THREAD_ID_BATCH)
          yield* readParents(missing.slice(at, at + THREAD_ID_BATCH));
        return workersByParent([...ids].map((id) => runningParents.get(id) ?? null));
      });

      /**
       * When the thread last did something. BB moves `updatedAt` on status
       * changes, so a thread running for an hour would read as an hour old: a
       * running thread's latest event says when it last acted.
       */
      const lastActivity = (thread: ThreadFields) =>
        RUNNING[thread.runtime.displayStatus]
          ? Effect.map(latestEventAt(sdk, thread.id), (at) => Math.max(thread.updatedAt, at))
          : Effect.succeed(thread.updatedAt);

      /** What the thread waits on; undefined when BB couldn't list its interactions. */
      const pendingOf = ({ id: threadId, hasPendingInteraction, archivedAt }: ThreadFields) =>
        hasPendingInteraction === true ||
        (hasPendingInteraction === undefined && archivedAt === null)
          ? attempt((signal) => sdk.threads.interactions.list({ threadId, signal })).pipe(
              Effect.map(pendingAsk),
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.succeed(null);

      /** `homeProject`: the reply's thread's project, where a thread needs no project label. */
      const threadInfo = Effect.fnUntraced(function* (
        thread: ThreadFields,
        workers: ReadonlyMap<string, number>,
        homeProject: string,
      ): Effect.fn.Return<ThreadInfo> {
        const { id, projectId, providerId, hasPendingInteraction } = thread;
        const [names, project, options, activity, pending] = yield* Effect.all(
          [
            providers(""),
            projectId === homeProject
              ? Effect.succeed(null)
              : Effect.map(projectName(projectId), (name) => ({ id: projectId, name })),
            threadModel(id),
            Effect.flatMap(lastActivity(thread), (at) =>
              Effect.map(latestMessage(id, at), (message) => ({ at, message })),
            ),
            pendingOf(thread),
          ],
          { concurrency: "unbounded" },
        );
        const provider = names.get(providerId);
        return {
          found: true,
          id,
          title: thread.title?.trim() || thread.titleFallback?.trim() || "Untitled thread",
          status: thread.runtime.displayStatus,
          // BB's flag where it gives one (an interaction it is still resolving counts); else whether one is pending.
          needsInput: hasPendingInteraction ?? (pending !== null && pending !== undefined),
          archived: thread.archivedAt !== null,
          provider: {
            id: providerId,
            name: provider?.name ?? null,
            logoUrl: provider?.logoUrl ?? null,
          },
          project,
          model: options.model,
          reasoning: options.reasoning,
          updatedAt: activity.at,
          lastMessage: activity.message,
          pending: pending ?? null,
          runningWorkers: workers.get(id) ?? 0,
        };
      });

      const subthreads = Effect.fnUntraced(function* (parentThreadId: string, homeProject: string) {
        const [listed, workers] = yield* Effect.all(
          [
            attempt((signal) =>
              sdk.threads.list({ parentThreadId, limit: MAX_SUBTHREADS + 1, signal }),
            ),
            runningWorkers,
          ],
          { concurrency: "unbounded" },
        );
        const children = listed.filter((thread) => thread.deletedAt === null);
        const threads = yield* Effect.forEach(
          children.slice(0, MAX_SUBTHREADS),
          (thread) => threadInfo(thread, workers, homeProject),
          READS,
        );
        // BB listed more than asked for: a deleted row dropped here doesn't make the list whole.
        return { mode: "subthreads", threads, truncated: listed.length > MAX_SUBTHREADS } as const;
      });

      const named = Effect.fnUntraced(function* (ids: readonly string[], homeProject: string) {
        const workers = yield* Effect.forkChild(runningWorkers);
        const threads = yield* Effect.forEach(
          ids,
          Effect.fnUntraced(function* (id): Effect.fn.Return<ThreadsView["threads"][number]> {
            if (!THREAD_ID.test(id)) return { found: false, id };
            const thread = yield* attempt((signal) =>
              sdk.threads.get({ threadId: id, signal }),
            ).pipe(Effect.orElseSucceed(() => null));
            if (thread === null || thread.deletedAt !== null) return { found: false, id };
            return yield* threadInfo(thread, yield* Fiber.join(workers), homeProject);
          }),
          READS,
        );
        return { mode: "ids", threads, truncated: false } as const;
      });

      return ProjectThreads.of({
        threads: (threadId, ids) =>
          Effect.gen(function* () {
            if (!THREAD_ID.test(threadId))
              return yield* refused("invalid", `"${threadId}" is not a thread id`);
            const own = yield* attempt((signal) => sdk.threads.get({ threadId, signal })).pipe(
              Effect.catch(() => refused("not-found", "BB has no such thread")),
            );
            const view = yield* ids === null
              ? subthreads(threadId, own.projectId)
              : named(ids, own.projectId);
            return { ok: true as const, ...view, fetchedAt: yield* Clock.currentTimeMillis };
          }).pipe(orFailure("BB couldn't read the threads")),
      });
    }),
  );
}
