// How often agents used each component, counted from the replies in the threads
// a person reads: this bb's visible ones and side chats. Each thread is read
// once and then only from its last counted reply on. The database holds names
// and counts, never what a block said.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OpenDatabase } from "../db";
import { COMPONENTS, TAUGHT_COMPONENTS, type ComponentName } from "../core/catalog";
import { RUNNING } from "../core/project";
import type { StoredUi } from "../core/reply";
import {
  addUsage,
  NO_USAGE,
  replyUsage,
  type ComponentCount,
  type ComponentUsage,
  type Usage,
  type UsageReport,
  type UsageStats,
} from "../core/usage";
import { mapLimit } from "./map-limit";
import { isGone, listThreads, newestReplies, type Thread } from "./threads";

export const USAGE_MIGRATION = `CREATE TABLE usage_threads (
    thread_id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    last_reply TEXT,
    usage TEXT NOT NULL
  );`;

/** Set once every thread was counted: until then the numbers are only part of them, and say so. */
const COUNTED_KEY = "usage:counted";

/** Threads read at a time. The first count reads every thread, while bb is in use. */
const READS = 2;
/** Threads checked and written together. */
const BATCH = 50;
/** Opening the page again this soon shows the numbers it has. */
const FRESH_MS = 15_000;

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
  /** The numbers once a count has finished, one already running included; `force` reads every thread again. */
  count(options: { readonly force: boolean }): Promise<UsageStats>;
  forget(threadId: string): void;
}

/** A side chat is hidden, yet a person reads it. Other hidden threads belong to plugins. */
async function listRead(sdk: BbPluginApi["sdk"]): Promise<Thread[]> {
  const visible = await listThreads(sdk, { includeHidden: false });
  const chats = await listThreads(sdk, { originPluginId: "side-chat" });
  return [...new Map([...visible, ...chats].map((thread) => [thread.id, thread])).values()];
}

export function createUsage(
  bb: Pick<BbPluginApi, "sdk" | "storage" | "log">,
  database: OpenDatabase,
  findUi: (threadId: string, id: string) => Promise<StoredUi | null>,
): UsageSource {
  /** The count under way; it resolves to what it found. */
  let running: Promise<UsageStats> | null = null;
  let progress = { done: 0, total: 0 };
  let error: string | null = null;
  let finishedAt = 0;
  /** Whether a page was told that a count runs: its next poll gets the outcome, not another count. */
  let polled = false;
  /** The last finished count's report, shown until the next one finishes. */
  let report: UsageReport | null = null;
  let counted = false;

  const isCounted = async () =>
    (counted ||= (await bb.storage.kv.get<boolean>(COUNTED_KEY)) === true);

  function currentReport(): UsageReport {
    return (report ??= reportOf(
      (database().prepare("SELECT usage FROM usage_threads").all() as Pick<Row, "usage">[]).map(
        (row) => JSON.parse(row.usage) as Usage,
      ),
    ));
  }

  /**
   * Reads a thread's replies, newest first, back to the last one counted. An
   * edited message drops the replies after it, so when that reply is gone the
   * read reaches the start and the thread is counted afresh.
   */
  async function countThread(thread: Thread, before: Row | undefined): Promise<Row> {
    let usage = NO_USAGE;
    let newest: string | null = null;
    for await (const reply of newestReplies(bb.sdk, thread.id, before !== undefined)) {
      if (before !== undefined && reply.id === before.last_reply) {
        usage = addUsage(JSON.parse(before.usage) as Usage, usage);
        newest ??= reply.id;
        break;
      }
      // A fork's copied replies keep their time, and count for the thread they
      // came from. Deleting that thread clears `sourceThreadId`, never `originKind`.
      if (thread.originKind !== null && reply.createdAt < thread.createdAt) break;
      newest ??= reply.id;
      usage = addUsage(usage, await replyUsage(reply.text, (id) => findUi(thread.id, id)));
    }
    return {
      thread_id: thread.id,
      updated_at: thread.updatedAt,
      last_reply: newest,
      usage: JSON.stringify(usage),
    };
  }

  /**
   * Keeps the counts of threads that are as they were before they were read.
   * One that changed meanwhile may have been read halfway through a reply,
   * which its timeline doesn't tell; the next count reads it again.
   */
  async function keep(rows: ReadonlyMap<string, Row>): Promise<void> {
    if (rows.size === 0) return;
    const now = await listThreads(bb.sdk, { threadIds: [...rows.keys()] });
    const db = database();
    const write = db.prepare(
      `INSERT INTO usage_threads (thread_id, updated_at, last_reply, usage)
       VALUES (@thread_id, @updated_at, @last_reply, @usage)
       ON CONFLICT (thread_id) DO UPDATE SET updated_at = excluded.updated_at,
         last_reply = excluded.last_reply, usage = excluded.usage`,
    );
    db.transaction(() => {
      for (const thread of now) {
        const row = rows.get(thread.id);
        if (row?.updated_at === thread.updatedAt && !RUNNING[thread.status]) write.run(row);
      }
    })();
  }

  async function countAll(force: boolean): Promise<void> {
    const db = database();
    // What shows until this count is done has none of its numbers.
    if ((await isCounted()) || error !== null) currentReport();
    const threads = await listRead(bb.sdk);
    const rows = new Map(
      (db.prepare("SELECT * FROM usage_threads").all() as Row[]).map((row) => [row.thread_id, row]),
    );
    const listed = new Set(threads.map((thread) => thread.id));
    const drop = db.prepare("DELETE FROM usage_threads WHERE thread_id = ?");
    for (const id of rows.keys()) if (!listed.has(id)) drop.run(id);
    // A running turn's messages aren't its reply yet: the thread counts once it stops.
    const changed = threads.filter(
      (thread) =>
        !RUNNING[thread.status] && (force || rows.get(thread.id)?.updated_at !== thread.updatedAt),
    );
    progress = { done: 0, total: changed.length };
    let failed = 0;
    for (let at = 0; at < changed.length; at += BATCH) {
      const read = new Map<string, Row>();
      // Each batch is kept before the next is read.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await mapLimit(changed.slice(at, at + BATCH), READS, async (thread) => {
        try {
          read.set(thread.id, await countThread(thread, force ? undefined : rows.get(thread.id)));
        } catch (cause) {
          if (isGone(cause)) return;
          failed += 1;
          bb.log.warn(`could not count the UI in ${thread.id}: ${messageOf(cause)}`);
        } finally {
          progress = { ...progress, done: progress.done + 1 };
        }
      });
      await keep(read);
    }
    if (failed > 0) {
      throw new Error(
        `${failed.toLocaleString()} of ${threads.length.toLocaleString()} threads couldn't be read`,
      );
    }
    await bb.storage.kv.set(COUNTED_KEY, true);
    counted = true;
  }

  /** Starts a count. Only one runs at a time: callers check `running` first. */
  function start(force: boolean): Promise<UsageStats> {
    progress = { done: 0, total: 0 };
    return (running = countAll(force)
      .then(
        () => (error = null),
        (cause: unknown) => {
          error = messageOf(cause);
          bb.log.warn(`could not count component use: ${error}`);
        },
      )
      .then(() => {
        report = null;
        finishedAt = Date.now();
        running = null;
        // Taken now: whoever waits for this count may only run after the next one began.
        return stats();
      }));
  }

  function stats(): UsageStats {
    const scan = running === null ? null : progress;
    // Before a first count has ended there are no numbers to work out.
    if (!counted && error === null) return { report: null, scan, error: null };
    const shown = currentReport();
    return {
      // A first count that missed threads shows what it has, beside its error.
      report: counted || shown.threads > 0 ? shown : null,
      scan,
      error: running === null ? error : null,
    };
  }

  return {
    async read({ refresh }) {
      const fresh = Date.now() - finishedAt <= FRESH_MS && (error === null || polled);
      if (running === null && (refresh || !fresh)) {
        // Nobody waits for it; it fails only once the plugin has stopped.
        start(false).catch(() => {});
      }
      await isCounted();
      polled = running !== null;
      return stats();
    },
    async count({ force }) {
      // A count already running may have passed threads that `force` must read again.
      while (force && running !== null) await running;
      return running ?? start(force);
    },
    forget(threadId) {
      const { changes } = database()
        .prepare("DELETE FROM usage_threads WHERE thread_id = ?")
        .run(threadId);
      // A count under way ends with a report without it.
      if (changes > 0 && running === null) report = null;
    },
  };
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Adds up every thread's counts. */
export function reportOf(threads: readonly Usage[]): UsageReport {
  const blocks = { ui: 0, app: 0, tool: 0, broken: 0 };
  let threadsWithUi = 0;
  const components = new Map<string, ComponentCount & { threads: number }>();
  for (const thread of threads) {
    if (thread.ui + thread.app > 0) threadsWithUi += 1;
    blocks.ui += thread.ui;
    blocks.app += thread.app;
    blocks.tool += thread.tool;
    blocks.broken += thread.broken;
    for (const [name, count] of Object.entries(thread.components)) {
      const had = components.get(name);
      components.set(name, {
        calls: count.calls + (had?.calls ?? 0),
        blocks: count.blocks + (had?.blocks ?? 0),
        threads: 1 + (had?.threads ?? 0),
      });
    }
  }
  const taught = new Set<string>(TAUGHT_COMPONENTS);
  const rows: ComponentUsage[] = (Object.keys(COMPONENTS) as ComponentName[])
    .filter((name) => taught.has(name) || components.has(name))
    .map((name) => ({
      name,
      group: COMPONENTS[name].group,
      calls: components.get(name)?.calls ?? 0,
      blocks: components.get(name)?.blocks ?? 0,
      threads: components.get(name)?.threads ?? 0,
    }));
  return {
    threads: threads.length,
    threadsWithUi,
    blocks,
    components: rows.sort(
      (a, b) => b.blocks - a.blocks || b.calls - a.calls || a.name.localeCompare(b.name),
    ),
  };
}
