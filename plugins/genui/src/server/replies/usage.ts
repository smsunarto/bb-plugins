// How often agents used each component, counted from the replies in the threads
// a person reads: this bb's visible ones and side chats. Each thread is read
// once and then only from its last counted reply on. The database holds names
// and counts, never what a block said.
import { Clock, Context, Effect, Layer, Stream } from "effect";
import type Sqlite from "better-sqlite3";
import { USAGE_TAG } from "../../contract/tags";
import { RUNNING } from "../../core/components/project/project";
import {
  addUsage,
  NO_USAGE,
  reportOf,
  shownUsage,
  type Usage,
  type UsageReport,
  type UsageStats,
} from "../../core/reply/usage";
import { attempt, Bb, CallFailed } from "../bb";
import { isGone, listThreads, newestReplies, type Thread } from "../bb-threads";
import { Database } from "../database";
import { SharedWork } from "../shared";
import { shownBlocks } from "./shown";
import { StoredUis } from "./stored-uis";

/** Set once every thread was counted: until then the numbers are only part of them, and say so. */
const COUNTED_KEY = "usage:counted";

/** Threads read at a time. The first count reads every thread, while bb is in use. */
const READS = 2;
/** Threads checked and written together. */
const BATCH = 50;
/** Opening the page again this soon shows the numbers it has. */
const FRESH_MS = 15_000;
/** How often open Usage pages hear how far a count is. */
const PROGRESS_MS = 1_000;
/** The count under way, as shared work: one at a time. */
const COUNT = "usage-count";

interface Row {
  readonly thread_id: string;
  readonly updated_at: number;
  /** The timeline row of the newest reply counted; null before the first. */
  readonly last_reply: string | null;
  readonly usage: string;
}

const usageOf = (row: Pick<Row, "usage">) => JSON.parse(row.usage) as Usage;

const readReport = (db: Sqlite.Database): UsageReport =>
  reportOf(
    (db.prepare("SELECT usage FROM usage_threads").all() as Pick<Row, "usage">[]).map(usageOf),
  );

/** The counted threads by id, without those bb no longer lists. */
const readRows = (listed: ReadonlySet<string>) => (db: Sqlite.Database) => {
  const drop = db.prepare("DELETE FROM usage_threads WHERE thread_id = ?");
  const rows = new Map<string, Row>();
  for (const row of db.prepare("SELECT * FROM usage_threads").all() as Row[]) {
    if (listed.has(row.thread_id)) rows.set(row.thread_id, row);
    else drop.run(row.thread_id);
  }
  return rows;
};

const writeRows = (rows: readonly Row[]) => (db: Sqlite.Database) => {
  const write = db.prepare(
    `INSERT INTO usage_threads (thread_id, updated_at, last_reply, usage)
     VALUES (@thread_id, @updated_at, @last_reply, @usage)
     ON CONFLICT (thread_id) DO UPDATE SET updated_at = excluded.updated_at,
       last_reply = excluded.last_reply, usage = excluded.usage`,
  );
  db.transaction(() => rows.forEach((row) => write.run(row)))();
};

export class UsageCounts extends Context.Service<
  UsageCounts,
  {
    /** The numbers as they stand, starting a count of what changed; without `refresh`, not when one just ran. */
    readonly read: (options: {
      readonly refresh: boolean;
    }) => Effect.Effect<UsageStats, CallFailed>;
    /** The numbers once a count has finished, one already running included; `force` reads every thread again. */
    readonly count: (options: { readonly force: boolean }) => Effect.Effect<UsageStats, CallFailed>;
    readonly forget: (threadId: string) => Effect.Effect<void, CallFailed>;
  }
>()("genui/server/UsageCounts") {
  static readonly layer = Layer.effect(
    UsageCounts,
    Effect.gen(function* () {
      const { sdk, storage, rpc } = yield* Bb;
      const { use } = yield* Database;
      const { share, settled } = yield* SharedWork;
      const uis = yield* StoredUis;

      /** How far the running count is; null while none runs. */
      let scan: { done: number; total: number } | null = null;
      let error: string | null = null;
      let finishedAt = 0;
      /** Whether a page was told that a count runs: its next read gets the outcome, not another count. */
      let polled = false;
      /** The last finished count's report, shown until the next one finishes. */
      let report: UsageReport | null = null;
      let counted = false;

      const isCounted = Effect.suspend(() =>
        counted
          ? Effect.succeed(true)
          : Effect.map(
              attempt(() => storage.kv.get<boolean>(COUNTED_KEY)),
              (stored) => (counted ||= stored === true),
            ),
      );
      const currentReport = use((db) => (report ??= readReport(db)));

      const stats = Effect.gen(function* () {
        // Before a first count has ended there are no numbers to work out.
        if (!counted && error === null) return { report: null, scan, error: null };
        const shown = yield* currentReport;
        return {
          // A first count that missed threads shows what it has, beside its error.
          report: counted || shown.threads > 0 ? shown : null,
          scan,
          error: scan === null ? error : null,
        };
      });

      /** A side chat is hidden, yet a person reads it. Other hidden threads belong to plugins. */
      const readThreads = Effect.gen(function* () {
        const visible = yield* listThreads(sdk, { includeHidden: false });
        const chats = yield* listThreads(sdk, { originPluginId: "side-chat" });
        return [...new Map([...visible, ...chats].map((thread) => [thread.id, thread])).values()];
      });

      /**
       * Reads a thread's replies, newest first, back to the last one counted. An
       * edited message drops the replies after it, so when that reply is gone the
       * read reaches the start and the thread is counted afresh.
       */
      const countThread = Effect.fnUntraced(function* (thread: Thread, before: Row | undefined) {
        let usage = NO_USAGE;
        let newest: string | null = null;
        yield* Stream.runForEachWhile(
          newestReplies(sdk, thread.id, before !== undefined),
          Effect.fnUntraced(function* (reply) {
            if (before !== undefined && reply.id === before.last_reply) {
              usage = addUsage(usageOf(before), usage);
              newest ??= reply.id;
              return false;
            }
            // A fork's copied replies keep their time, and count for the thread they
            // came from. Deleting that thread clears `sourceThreadId`, never `originKind`.
            if (thread.originKind !== null && reply.createdAt < thread.createdAt) return false;
            newest ??= reply.id;
            const shown = yield* shownBlocks(reply.text, (id) => uis.read(thread.id, id));
            usage = addUsage(usage, shownUsage(shown));
            return true;
          }),
        );
        return {
          thread_id: thread.id,
          updated_at: thread.updatedAt,
          last_reply: newest,
          usage: JSON.stringify(usage),
        } satisfies Row;
      });

      /**
       * Keeps the counts of threads that are as they were before they were read.
       * One that changed meanwhile may have been read halfway through a reply,
       * which its timeline doesn't tell; the next count reads it again.
       */
      const keep = Effect.fnUntraced(function* (rows: ReadonlyMap<string, Row>) {
        if (rows.size === 0) return;
        const now = yield* listThreads(sdk, { threadIds: [...rows.keys()] });
        yield* use(
          writeRows(
            now.flatMap((thread) => {
              const row = rows.get(thread.id);
              return row?.updated_at === thread.updatedAt && !RUNNING[thread.status] ? [row] : [];
            }),
          ),
        );
      });

      const countAll = Effect.fnUntraced(function* (force: boolean) {
        // What shows until this count is done has none of its numbers.
        if ((yield* isCounted) || error !== null) yield* currentReport;
        const threads = yield* readThreads;
        const rows = yield* use(readRows(new Set(threads.map((thread) => thread.id))));
        // A running turn's messages aren't its reply yet: the thread counts once it stops.
        const changed = threads.filter(
          (thread) =>
            !RUNNING[thread.status] &&
            (force || rows.get(thread.id)?.updated_at !== thread.updatedAt),
        );
        let done = 0;
        let failed = 0;
        let toldAt = 0;
        const progress = Effect.map(Clock.currentTimeMillis, (now) => {
          scan = { done, total: changed.length };
          if (now - toldAt < PROGRESS_MS) return;
          toldAt = now;
          rpc.experimental_invalidate([USAGE_TAG]);
        });
        yield* progress;
        for (let at = 0; at < changed.length; at += BATCH) {
          const read = new Map<string, Row>();
          yield* Effect.forEach(
            changed.slice(at, at + BATCH),
            (thread) =>
              countThread(thread, force ? undefined : rows.get(thread.id)).pipe(
                Effect.map((row) => void read.set(thread.id, row)),
                Effect.catch((cause) => {
                  if (isGone(cause)) return Effect.void;
                  failed += 1;
                  return Effect.logWarning(
                    `could not count the UI in ${thread.id}: ${cause.message}`,
                  );
                }),
                Effect.ensuring(
                  Effect.suspend(() => {
                    done += 1;
                    return progress;
                  }),
                ),
              ),
            { concurrency: READS, discard: true },
          );
          // Each batch is kept before the next is read.
          yield* keep(read);
        }
        if (failed > 0)
          return yield* Effect.fail(
            CallFailed.from(
              new Error(
                `${failed.toLocaleString()} of ${threads.length.toLocaleString()} threads couldn't be read`,
              ),
            ),
          );
        yield* attempt(() => storage.kv.set(COUNTED_KEY, true));
        counted = true;
      });

      /** Joins the count under way, or starts one. */
      const run = (force: boolean) =>
        Effect.suspend(() => {
          scan ??= { done: 0, total: 0 };
          return share(
            COUNT,
            countAll(force).pipe(
              Effect.match({ onFailure: ({ message }) => message, onSuccess: () => null }),
              Effect.tap((trouble) =>
                trouble === null
                  ? Effect.void
                  : Effect.logWarning(`could not count component use: ${trouble}`),
              ),
              Effect.flatMap((trouble) =>
                Effect.flatMap(Clock.currentTimeMillis, (now) => {
                  error = trouble;
                  report = null;
                  finishedAt = now;
                  scan = null;
                  rpc.experimental_invalidate([USAGE_TAG]);
                  // Taken now: whoever waits for this count may only run after the next one began.
                  return stats;
                }),
              ),
            ),
          );
        });

      return UsageCounts.of({
        read: Effect.fnUntraced(function* ({ refresh }) {
          const now = yield* Clock.currentTimeMillis;
          const fresh = now - finishedAt <= FRESH_MS && (error === null || polled);
          // Nobody waits for it: the shared work goes on without this caller.
          if (scan === null && (refresh || !fresh))
            yield* Effect.forkChild(Effect.ignore(run(false)), { startImmediately: true });
          yield* isCounted;
          polled = scan !== null;
          return yield* stats;
        }),
        count: Effect.fnUntraced(function* ({ force }) {
          // A count already running may have passed threads that `force` must read again.
          while (force && scan !== null) yield* settled(COUNT);
          return yield* run(force);
        }),
        forget: (threadId) =>
          use((db) => {
            const { changes } = db
              .prepare("DELETE FROM usage_threads WHERE thread_id = ?")
              .run(threadId);
            // A count under way ends with a report without it.
            if (changes > 0 && scan === null) report = null;
          }),
      });
    }),
  );
}
