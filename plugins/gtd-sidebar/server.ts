// @smsunarto/bb-plugin-gtd-sidebar backend — the snooze store, the forked
// Thread list's layout preferences, and thread naming.
//
// Snoozes live in the plugin's own SQLite database, never on bb's thread.
// Putting them on the thread would mean a schema change, a wire change, and a
// HOST_DAEMON_PROTOCOL_VERSION bump for something only this sidebar
// understands. Here, uninstalling the plugin removes this database with it.
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
// Relative, not the `@/` alias the frontend uses: bb loads this file directly
// as a path source, so nothing rewrites tsconfig paths for it.
import type { ThreadLifecycleRow } from "./lib/lifecycle.ts";
import { threadFamilyIds } from "./lib/thread-family.ts";
import { stayOpenReason } from "./lib/long-lived.ts";
import { registerThreadNaming } from "./thread-naming-server.ts";
import { RETIRED_PROJECT_MIGRATIONS } from "./lib/retired-project-migrations.ts";
import { RETIRED_BOT_MIGRATIONS } from "./lib/retired-bot-migrations.ts";
import { GTD_TAGS, gtdSidebarRpcContract } from "./lib/rpc-contract.ts";
import {
  createAutomationThreadsStore,
  createExpandedThreadsStore,
} from "./lib/expanded-threads-store.ts";

// Append-only: bb applies these by position, so the retired `settled_at` and
// `archived_thread_ids` columns stay declared and simply go unread.
const migrations = [
  `CREATE TABLE IF NOT EXISTS thread_lifecycle (
     thread_id      TEXT PRIMARY KEY,
     settled_at     INTEGER,
     snoozed_until  INTEGER,
     snoozed_at     INTEGER
   )`,
  `ALTER TABLE thread_lifecycle ADD COLUMN archived_thread_ids TEXT`,
  `DELETE FROM thread_lifecycle WHERE snoozed_until IS NULL`,
];

/** One row of the `readAll` SELECT, whose WHERE makes both times non-null. */
interface LifecycleDbRow {
  thread_id: string;
  snoozed_until: number;
  snoozed_at: number;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    railVisibility: {
      type: "string",
      label: "Rail visibility",
      description: "Per-item visibility overrides. Use Threads → Customize rail to edit.",
      default: "",
    },
    localMachineId: {
      type: "string",
      label: "Local machine",
      description: "Machine ID whose threads show no machine globe. Empty uses bb's primary host.",
      default: "",
    },
    groupThreadsByProject: {
      type: "boolean",
      label: "Group threads by project",
      description: "Organize each sidebar shelf into project groups.",
      default: true,
    },
    automaticallyNameThreads: {
      type: "boolean",
      label: "Let agents name threads",
      description:
        "Opt in to instructions that have each main thread's agent title it on the first request and rename it when the work changes direction, following your project naming rules.",
      default: false,
    },
    mobileHaptics: {
      type: "boolean",
      label: "Enable mobile haptics",
      description:
        "Opt in to a selection haptic when tapping an item in a row's long-press sheet in bb's mobile app (iOS and Android). Long-press menus work without it.",
      default: false,
    },
  });
  const { renameCommand } = registerThreadNaming(bb, {
    settings,
  });

  const db = bb.storage.database();
  // One positional list for the whole database. New migrations go at the very end.
  bb.storage.migrate(db, [...migrations, ...RETIRED_PROJECT_MIGRATIONS, ...RETIRED_BOT_MIGRATIONS]);

  // The columns stay nullable because migrations are append-only, so the
  // read drops any row an older build left with one time missing.
  const readAll = (): ThreadLifecycleRow[] =>
    (
      db
        .prepare(
          `SELECT thread_id, snoozed_until, snoozed_at FROM thread_lifecycle
             WHERE snoozed_until IS NOT NULL AND snoozed_at IS NOT NULL`,
        )
        .all() as LifecycleDbRow[]
    ).map((row) => ({
      threadId: row.thread_id,
      snoozedUntil: row.snoozed_until,
      snoozedAt: row.snoozed_at,
    }));

  const writeSnooze = db.prepare(
    `INSERT INTO thread_lifecycle (thread_id, snoozed_until, snoozed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         snoozed_until = excluded.snoozed_until,
         snoozed_at = excluded.snoozed_at`,
  );
  const deleteSnooze = db.prepare(`DELETE FROM thread_lifecycle WHERE thread_id = ?`);

  const clear = (threadId: string): void => {
    if (deleteSnooze.run(threadId).changes > 0) {
      bb.rpc.experimental_invalidate([GTD_TAGS.lifecycle]);
    }
  };

  // Snooze and wake run one at a time in arrival order. Each reads the family
  // before it writes, so an Undo that follows its snooze could otherwise
  // finish first and leave the thread parked.
  let lifecycleWrites: Promise<unknown> = Promise.resolve();
  const serializeLifecycle = <T>(write: () => Promise<T>): Promise<T> => {
    const result = lifecycleWrites.then(write);
    lifecycleWrites = result.catch(() => {});
    return result;
  };

  /** One page is already generous; the loop is for the account that isn't. */
  const THREAD_PAGE_SIZE = 200;

  const familyIds = (threadId: string) =>
    threadFamilyIds(
      threadId,
      (parentThreadId, offset) =>
        bb.sdk.threads.list({
          archived: false,
          includeHidden: true,
          parentThreadId,
          limit: THREAD_PAGE_SIZE,
          offset,
        }),
      THREAD_PAGE_SIZE,
    );

  // Family folds kept in plugin KV; each write refreshes every window's fold read.
  const expandedThreads = createExpandedThreadsStore(bb, () => {
    bb.rpc.experimental_invalidate([GTD_TAGS.collapsed]);
  });
  // Each fold reads the stored list before it writes, so folds run one at a
  // time: two windows toggling different families must both land.
  let foldWrites: Promise<unknown> = Promise.resolve();
  const serializeFolds = <T>(write: () => Promise<T>): Promise<T> => {
    const result = foldWrites.then(write);
    foldWrites = result.catch(() => {});
    return result;
  };
  const setExpanded = (threadId: string, expanded: boolean) =>
    serializeFolds(async () => {
      const current = await expandedThreads.read();
      const next = current.filter((id) => id !== threadId);
      if (expanded) next.push(threadId);
      if (next.length !== current.length || current.some((id, index) => id !== next[index])) {
        await expandedThreads.write(next);
      }
      return next;
    });

  // Threads shelved on Automation, kept in plugin KV like the folds and
  // written one at a time for the same reason.
  const automationThreads = createAutomationThreadsStore(bb, () => {
    bb.rpc.experimental_invalidate([GTD_TAGS.automation]);
  });
  let automationWrites: Promise<unknown> = Promise.resolve();
  const setAutomation = (threadId: string, automation: boolean) => {
    const result = automationWrites.then(async () => {
      const current = await automationThreads.read();
      if (current.includes(threadId) === automation) return current;
      return automationThreads.write(
        automation ? [...current, threadId] : current.filter((id) => id !== threadId),
      );
    });
    automationWrites = result.catch(() => {});
    return result;
  };

  const shelveCommand = cliCommand({
    summary: "Move a thread onto a shelf: automation, or default to return it.",
    options: {
      shelf: {
        type: "string",
        description:
          "automation: the folded Automation shelf, for long-lived threads that work unattended; default: back to the shelf its activity picks (required).",
      },
    },
    positionals: [
      {
        name: "threadId",
        description: "Thread to move (thr_…); defaults to the thread this command runs from.",
      },
    ],
    async run({ options: { shelf }, positionals }, context) {
      const threadId = positionals.threadId ?? context.threadId;
      if (threadId === undefined || !threadId.startsWith("thr_")) {
        throw new PluginCliError("Pass a thread id (thr_…) or run this command from a thread.", {
          code: "missing_thread",
          exitCode: 2,
        });
      }
      if (shelf !== "automation" && shelf !== "default") {
        throw new PluginCliError("Pass --shelf automation or --shelf default.", {
          code: "invalid_shelf",
          exitCode: 2,
          hint: "bb gtd-sidebar shelve <thread id> --shelf automation",
        });
      }
      const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
      if (thread === null) {
        throw new PluginCliError(`No thread ${threadId}.`, { code: "unknown_thread" });
      }
      await setAutomation(threadId, shelf === "automation");
      const where = shelf === "automation" ? "the Automation shelf" : "its default shelf";
      return { exitCode: 0, stdout: `Moved "${thread.title ?? threadId}" to ${where}.\n` };
    },
  });

  bb.rpc.register(
    gtdSidebarRpcContract,
    {
      async listCollapsedThreads({ familyIds }) {
        const expanded = new Set(await expandedThreads.read());
        return { threadIds: familyIds.filter((id) => !expanded.has(id)) };
      },
      async setThreadCollapsed({ threadId, collapsed }) {
        return { expandedThreadIds: await setExpanded(threadId, !collapsed) };
      },
      async listAutomationThreads() {
        return { threadIds: await automationThreads.read() };
      },
      async listLifecycle() {
        return { rows: readAll() };
      },
      // Each write refreshes every window's lifecycle read.
      snooze: ({ threadId, snoozedUntil }) =>
        serializeLifecycle(async () => {
          const refusal = await snoozeRefusal(bb, threadId);
          if (refusal !== null) {
            // Nothing is written. The refresh drops the window's prediction.
            bb.rpc.experimental_invalidate([GTD_TAGS.lifecycle]);
            return { ok: false, reason: refusal, rows: readAll() };
          }
          const ids = await familyIds(threadId);
          const snoozedAt = Date.now();
          db.transaction(() => {
            for (const id of ids) writeSnooze.run(id, snoozedUntil, snoozedAt);
          })();
          bb.rpc.experimental_invalidate([GTD_TAGS.lifecycle]);
          return { ok: true, rows: readAll() };
        }),
      unsnooze: ({ threadId }) =>
        serializeLifecycle(async () => {
          const ids = await familyIds(threadId);
          db.transaction(() => {
            for (const id of ids) deleteSnooze.run(id);
          })();
          bb.rpc.experimental_invalidate([GTD_TAGS.lifecycle]);
          return { ok: true, rows: readAll() };
        }),
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Snooze and label threads for the GTD Sidebar, an action-oriented sidebar that groups threads by who can act next.",
    },
  );

  // A deleted thread must not leave a row behind that would park a future
  // thread reusing the id, and stale rows accumulate otherwise.
  bb.events.on("thread.deleted", async ({ thread }) => {
    clear(thread.id);
    // An opened family whose parent is gone would otherwise stay listed.
    if ((await expandedThreads.read()).includes(thread.id)) {
      await setExpanded(thread.id, false);
    }
    await setAutomation(thread.id, false);
  });

  bb.cli.register(
    defineCli({
      name: "gtd-sidebar",
      summary: "Manage GTD Sidebar threads.",
      usageErrorExitCode: 2,
      commands: {
        rename: renameCommand,
        shelve: shelveCommand,
      },
    }),
  );
}

/**
 * Why `threadId` may not be snoozed, or null when it may. A thread that stays
 * open (lib/long-lived) is refused, and so is one whose origin can't be read:
 * the check fails closed. The app never offers either snooze; this refuses
 * one from the CLI or an older window too. Only the root is checked, since a
 * Captain is never nested under another thread.
 */
async function snoozeRefusal(bb: BbPluginApi, threadId: string): Promise<string | null> {
  try {
    return stayOpenReason(await bb.sdk.threads.get({ threadId }));
  } catch {
    return "Couldn’t check whether this thread stays open, so it wasn’t snoozed";
  }
}
