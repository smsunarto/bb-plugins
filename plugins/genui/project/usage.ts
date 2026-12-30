// How often agents used each component, counted from the replies in this bb's
// threads. Each thread is read once and then only from its last counted reply
// on. The database holds names and counts, never what a block said.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OpenDatabase } from "../db";
import { COMPONENTS, TAUGHT_COMPONENTS, type ComponentName } from "../core/catalog";
import { RUNNING } from "../core/project";
import type { StoredUi } from "../core/reply";
import {
  addUsage,
  NO_USAGE,
  replyUsage,
  type ComponentUsage,
  type Usage,
  type UsageReport,
  type UsageStats,
} from "../core/usage";
import { mapLimit } from "./environments";

export const USAGE_MIGRATION = `CREATE TABLE usage_threads (
    thread_id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    last_reply TEXT,
    usage TEXT NOT NULL
  );`;

/** Set once every thread was counted: until then the numbers are only part of them. */
const COUNTED_KEY = "usage:counted";

const LIST_PAGE = 200;
/** The most bb's timeline reads at once. */
const TIMELINE_PAGE = 100;
/** Threads read at a time. The first count reads every thread, while bb is in use. */
const READS = 2;
/** Opening the page again this soon shows the numbers it has. */
const FRESH_MS = 15_000;

type Sdk = BbPluginApi["sdk"];
type Thread = Awaited<ReturnType<Sdk["threads"]["list"]>>[number];
type Cursor = { readonly anchorId: string; readonly anchorSeq: number } | null;

interface Row {
  readonly thread_id: string;
  readonly updated_at: number;
  /** The timeline row of the newest reply counted; null before the first. */
  readonly last_reply: string | null;
  readonly usage: string;
}

export interface UsageSource {
  /** The numbers as they stand, starting a count of what changed; without `refresh`, not when one just ran. */
  read(options: { readonly refresh: boolean }): Promise<UsageStats>;
  /** The numbers once a count has finished; `force` reads every thread again. */
  count(options: { readonly force: boolean }): Promise<UsageStats>;
  forget(threadId: string): void;
}

export function createUsage(
  bb: Pick<BbPluginApi, "sdk" | "storage" | "log">,
  database: OpenDatabase,
  findUi: (threadId: string, id: string) => Promise<StoredUi | null>,
): UsageSource {
  let running: Promise<void> | null = null;
  let progress = { done: 0, total: 0 };
  let error: string | null = null;
  let finishedAt = 0;
  /** The report for the rows as they stand; dropped when one changes. */
  let report: UsageReport | null = null;

  async function listThreads(): Promise<Thread[]> {
    const threads: Thread[] = [];
    for (;;) {
      const page = await bb.sdk.threads.list({ limit: LIST_PAGE, offset: threads.length });
      threads.push(...page);
      if (page.length < LIST_PAGE) return threads;
    }
  }

  const page = (threadId: string, cursor: Cursor) =>
    bb.sdk.threads.timeline({
      threadId,
      segmentLimit: TIMELINE_PAGE,
      deferContent: true,
      ...(cursor === null
        ? {}
        : { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: cursor.anchorSeq }),
    });

  /**
   * Reads a thread's replies, newest first, back to the last one counted. An
   * edited message drops the replies after it, so when that reply is gone the
   * read reaches the start and the thread is counted afresh.
   */
  async function countThread(thread: Thread, before: Row | undefined): Promise<void> {
    let usage = NO_USAGE;
    let newest: string | null = null;
    let cursor: Cursor = null;
    read: for (;;) {
      const { rows, timelinePage } = await page(thread.id, cursor);
      for (const row of [...rows].reverse()) {
        if (row.kind !== "conversation" || row.role !== "assistant") continue;
        if (before !== undefined && row.id === before.last_reply) {
          usage = addUsage(JSON.parse(before.usage) as Usage, usage);
          newest ??= row.id;
          break read;
        }
        // A fork's copied replies keep their time, and count for the thread they came from.
        if (thread.sourceThreadId !== null && row.createdAt < thread.createdAt) break read;
        newest ??= row.id;
        usage = addUsage(usage, await replyUsage(row.text, (id) => findUi(thread.id, id)));
      }
      const older: Cursor = timelinePage.olderCursor;
      if (older === null || older.anchorId === cursor?.anchorId) break;
      cursor = older;
    }
    database()
      .prepare(
        `INSERT INTO usage_threads (thread_id, updated_at, last_reply, usage) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET updated_at = excluded.updated_at,
           last_reply = excluded.last_reply, usage = excluded.usage`,
      )
      .run(thread.id, thread.updatedAt, newest, JSON.stringify(usage));
    report = null;
  }

  async function countAll(force: boolean): Promise<void> {
    const db = database();
    const threads = await listThreads();
    const rows = new Map(
      (db.prepare("SELECT * FROM usage_threads").all() as Row[]).map((row) => [row.thread_id, row]),
    );
    const listed = new Set(threads.map((thread) => thread.id));
    for (const id of rows.keys()) if (!listed.has(id)) forget(id);
    // A running turn's messages aren't its reply yet: the thread counts once it stops.
    const changed = threads.filter(
      (thread) =>
        !RUNNING[thread.status] && (force || rows.get(thread.id)?.updated_at !== thread.updatedAt),
    );
    progress = { done: 0, total: changed.length };
    const failures = await mapLimit(changed, READS, async (thread) => {
      try {
        await countThread(thread, force ? undefined : rows.get(thread.id));
        return 0;
      } catch (cause) {
        bb.log.warn(`could not count the UI in ${thread.id}: ${messageOf(cause)}`);
        return 1;
      } finally {
        progress = { ...progress, done: progress.done + 1 };
      }
    });
    const failed = failures.reduce<number>((sum, one) => sum + one, 0);
    if (failed > 0 && failed === changed.length) throw new Error("bb couldn't read its threads");
    await bb.storage.kv.set(COUNTED_KEY, true);
  }

  function start(force: boolean): Promise<void> {
    progress = { done: 0, total: 0 };
    const run = countAll(force)
      .then(
        () => (error = null),
        (cause: unknown) => {
          error = messageOf(cause);
          bb.log.warn(`could not count component use: ${error}`);
        },
      )
      .then(() => {
        finishedAt = Date.now();
        if (running === run) running = null;
      });
    running = run;
    return run;
  }

  function forget(threadId: string): void {
    database().prepare("DELETE FROM usage_threads WHERE thread_id = ?").run(threadId);
    report = null;
  }

  async function stats(): Promise<UsageStats> {
    const counted = (await bb.storage.kv.get<boolean>(COUNTED_KEY)) === true;
    if (counted) {
      report ??= reportOf(
        (database().prepare("SELECT usage FROM usage_threads").all() as Pick<Row, "usage">[]).map(
          (row) => JSON.parse(row.usage) as Usage,
        ),
      );
    }
    return {
      report: counted ? report : null,
      scan: running === null ? null : progress,
      error: running === null ? error : null,
    };
  }

  return {
    read({ refresh }) {
      if (running === null && (refresh || Date.now() - finishedAt > FRESH_MS)) void start(false);
      return stats();
    },
    async count({ force }) {
      // A count already running may have passed threads that `force` must read again.
      if (running !== null) await running;
      await start(force);
      return stats();
    },
    forget,
  };
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Adds up every thread's counts. */
export function reportOf(threads: readonly Usage[]): UsageReport {
  const { components, ...blocks } = threads.reduce(addUsage, NO_USAGE);
  const inThreads = new Map<string, number>();
  for (const thread of threads) {
    for (const name of Object.keys(thread.components)) {
      inThreads.set(name, (inThreads.get(name) ?? 0) + 1);
    }
  }
  const taught = new Set<string>(TAUGHT_COMPONENTS);
  const rows: ComponentUsage[] = (Object.keys(COMPONENTS) as ComponentName[])
    .filter((name) => taught.has(name) || components[name] !== undefined)
    .map((name) => ({
      name,
      group: COMPONENTS[name].group,
      calls: components[name]?.calls ?? 0,
      blocks: components[name]?.blocks ?? 0,
      threads: inThreads.get(name) ?? 0,
    }));
  return {
    threads: threads.length,
    threadsWithUi: threads.filter(({ ui, app }) => ui + app > 0).length,
    blocks,
    components: rows.sort(
      (a, b) => b.blocks - a.blocks || b.calls - a.calls || a.name.localeCompare(b.name),
    ),
  };
}
