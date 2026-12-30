// @smsunarto/bb-plugin-gtd-sidebar backend — the snooze store, the forked
// Thread list's layout preferences, and thread naming.
//
// Snoozes live in the plugin's own SQLite database, never on bb's thread.
// Putting them on the thread would mean a schema change, a wire change, and a
// HOST_DAEMON_PROTOCOL_VERSION bump for something only this sidebar
// understands. Here, uninstalling the plugin removes this database with it.
import { randomUUID } from "node:crypto";
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
// Relative, not the `@/` alias the frontend uses: bb loads this file directly
// as a path source, so nothing rewrites tsconfig paths for it.
import type { ThreadLifecycleRow } from "./lib/lifecycle.ts";
import { threadFamilyIds } from "./lib/thread-family.ts";
import { stayOpenReason } from "./lib/long-lived.ts";
import { createThreadModels } from "./lib/thread-models.ts";
import { createProjectFolders } from "./lib/project-folders.ts";
import { registerThreadNaming } from "./thread-naming-server.ts";
import { RETIRED_PROJECT_MIGRATIONS } from "./lib/retired-project-migrations.ts";
import { RETIRED_BOT_MIGRATIONS } from "./lib/retired-bot-migrations.ts";
import {
  GTD_TAGS,
  gtdSidebarRpcContract,
  type AutoSettleBehavior,
  type ThreadGroupRecord,
} from "./lib/rpc-contract.ts";
import {
  createAutomationThreadsStore,
  createExpandedThreadsStore,
} from "./lib/expanded-threads-store.ts";
import {
  createAutoSettleService,
  fetchActiveSweepThreads,
  parseAutoSettleIdleDays,
  selectNextActionThread,
} from "./lib/auto-settle.ts";
import { normalizeGroupIcon } from "./lib/thread-groups.ts";
import { BLOCKED_MIGRATIONS, createBlockedMarks } from "./lib/blocked-marks.ts";
import { blockedCommand, MARK_BLOCKED, registerMarkBlocked } from "./lib/blocked-agent.ts";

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

// Append-only migrations for auto-settle opt-outs and cross-project thread groups.
// Always appended at the very end of `bb.storage.migrate`.
const WORKFLOW_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_auto_settle (
     thread_id  TEXT PRIMARY KEY,
     behavior   TEXT NOT NULL CHECK (behavior IN ('default', 'never')),
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS thread_groups (
     id         TEXT PRIMARY KEY,
     name       TEXT NOT NULL,
     icon       TEXT NOT NULL DEFAULT 'Folder',
     collapsed  INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS thread_group_members (
     thread_id  TEXT PRIMARY KEY,
     group_id   TEXT NOT NULL REFERENCES thread_groups(id) ON DELETE CASCADE,
     added_at   INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS thread_group_members_by_group
     ON thread_group_members (group_id)`,
];

/** One row of the `readAll` SELECT, whose WHERE makes both times non-null. */
interface LifecycleDbRow {
  thread_id: string;
  snoozed_until: number;
  snoozed_at: number;
}

interface AutoSettleDbRow {
  thread_id: string;
  behavior: AutoSettleBehavior;
}

interface ThreadGroupDbRow {
  id: string;
  name: string;
  icon: string;
  collapsed: number;
  created_at: number;
  updated_at: number;
}

interface ThreadGroupMemberDbRow {
  thread_id: string;
  group_id: string;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    railVisibility: {
      type: "string",
      label: "Rail visibility",
      description: "What the rail shows. Use the pins in the rail's More menu to edit.",
      default: "",
    },
    localMachineId: {
      type: "string",
      label: "Local machine",
      description:
        "ID of the machine you sit at. Its threads show no machine globe, and project folders open there. Empty uses bb's primary host.",
      default: "",
    },
    groupThreadsByProject: {
      type: "boolean",
      label: "Group threads by project",
      description: "Organize sidebar shelves into project groups. Settled stays one flat list.",
      default: true,
    },
    enableThreadGroups: {
      type: "boolean",
      label: "Enable thread groups",
      description:
        "Group threads across projects and machines with collapsible group headers and batch actions.",
      default: true,
    },
    autoSettleIdleDays: {
      type: "string",
      label: "Auto-settle idle threads (days)",
      description:
        "Settle a thread, and the threads under it, once you have read it and left it this many days with no question, Source Control card or open pull request. Needs Source Control. Set to 0 to disable.",
      default: "7",
    },
    automaticallyNameThreads: {
      type: "boolean",
      label: "Let agents name threads",
      description:
        "Opt in to instructions that have the agent of each main thread you start title it on the first request and rename it when the work changes direction, following your project naming rules.",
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
    tools: [MARK_BLOCKED],
  });

  const db = bb.storage.database();
  // One positional list for the whole database. New migrations go at the very end.
  bb.storage.migrate(db, [
    ...migrations,
    ...RETIRED_PROJECT_MIGRATIONS,
    ...RETIRED_BOT_MIGRATIONS,
    ...WORKFLOW_MIGRATIONS,
    ...BLOCKED_MIGRATIONS,
  ]);
  const blockedMarks = createBlockedMarks(bb, db, () => {
    bb.rpc.experimental_invalidate([GTD_TAGS.blocked]);
  });
  registerMarkBlocked(bb, blockedMarks);
  const readBlockedIds = () => new Set(blockedMarks.list().map(({ threadId }) => threadId));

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

  // Per-thread auto-settle opt-outs (`default` removes the row; `never` persists).
  const readAutoSettleRows = db.prepare(
    `SELECT thread_id, behavior FROM thread_auto_settle WHERE behavior = 'never'`,
  );
  const writeAutoSettle = db.prepare(
    `INSERT INTO thread_auto_settle (thread_id, behavior, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         behavior = excluded.behavior,
         updated_at = excluded.updated_at`,
  );
  const optOutAutoSettle = db.prepare(
    `INSERT INTO thread_auto_settle (thread_id, behavior, updated_at)
       VALUES (?, 'never', ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         behavior = 'never',
         updated_at = excluded.updated_at
       WHERE thread_auto_settle.behavior != 'never'`,
  );
  const deleteAutoSettle = db.prepare(`DELETE FROM thread_auto_settle WHERE thread_id = ?`);

  const readAutoSettleMap = (): Map<string, AutoSettleBehavior> => {
    const map = new Map<string, AutoSettleBehavior>();
    for (const row of readAutoSettleRows.all() as AutoSettleDbRow[]) {
      map.set(row.thread_id, row.behavior);
    }
    return map;
  };
  const readAutoSettleRecord = (): Record<string, AutoSettleBehavior> =>
    Object.fromEntries(readAutoSettleMap());

  // Cross-project thread groups and memberships.
  const selectGroups = db.prepare(
    `SELECT id, name, icon, collapsed, created_at, updated_at
       FROM thread_groups
       ORDER BY created_at ASC, id ASC`,
  );
  const selectGroupById = db.prepare(
    `SELECT id, name, icon, collapsed, created_at, updated_at
       FROM thread_groups
       WHERE id = ?`,
  );
  const selectAllGroupMembers = db.prepare(
    `SELECT thread_id, group_id
       FROM thread_group_members
       ORDER BY added_at ASC, thread_id ASC`,
  );
  const selectMemberGroup = db.prepare(
    `SELECT group_id FROM thread_group_members WHERE thread_id = ?`,
  );
  const insertGroup = db.prepare(
    `INSERT INTO thread_groups (id, name, icon, collapsed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const updateGroupStmt = db.prepare(
    `UPDATE thread_groups
       SET name = ?, icon = ?, collapsed = ?, updated_at = ?
       WHERE id = ?`,
  );
  const deleteGroupMembersByGroup = db.prepare(
    `DELETE FROM thread_group_members WHERE group_id = ?`,
  );
  const deleteGroupStmt = db.prepare(`DELETE FROM thread_groups WHERE id = ?`);
  const upsertGroupMember = db.prepare(
    `INSERT INTO thread_group_members (thread_id, group_id, added_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         group_id = excluded.group_id,
         added_at = excluded.added_at`,
  );
  const insertGroupMemberIfAbsent = db.prepare(
    `INSERT OR IGNORE INTO thread_group_members (thread_id, group_id, added_at)
       VALUES (?, ?, ?)`,
  );
  const deleteGroupMember = db.prepare(`DELETE FROM thread_group_members WHERE thread_id = ?`);

  const readAllGroups = (): ThreadGroupRecord[] => {
    const groups = selectGroups.all() as ThreadGroupDbRow[];
    if (groups.length === 0) return [];
    const membersByGroup = new Map<string, string[]>();
    for (const member of selectAllGroupMembers.all() as ThreadGroupMemberDbRow[]) {
      const list = membersByGroup.get(member.group_id);
      if (list) list.push(member.thread_id);
      else membersByGroup.set(member.group_id, [member.thread_id]);
    }
    return groups.map((row) => ({
      id: row.id,
      name: row.name,
      icon: normalizeGroupIcon(row.icon),
      collapsed: row.collapsed !== 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      threadIds: membersByGroup.get(row.id) ?? [],
    }));
  };

  const clear = (threadId: string): void => {
    if (deleteSnooze.run(threadId).changes > 0) {
      bb.rpc.experimental_invalidate([GTD_TAGS.lifecycle]);
    }
    if (deleteAutoSettle.run(threadId).changes > 0) {
      bb.rpc.experimental_invalidate([GTD_TAGS.autoSettle]);
    }
    if (deleteGroupMember.run(threadId).changes > 0) {
      bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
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

  const projectFolders = createProjectFolders(
    bb,
    async () => (await settings.get()).localMachineId,
  );
  settings.onChange((next, previous) => {
    if (next.localMachineId !== previous.localMachineId) {
      bb.rpc.experimental_invalidate([GTD_TAGS.projectFolders]);
    }
  });
  const threadModels = createThreadModels(bb);

  bb.rpc.register(
    gtdSidebarRpcContract,
    {
      async listProjectFolders() {
        return { folders: await projectFolders.list() };
      },
      openProjectFolder: ({ projectId }) => projectFolders.open(projectId),
      async listExpandedThreads() {
        return { threadIds: await expandedThreads.read() };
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
          const unblocked = db.transaction(() => {
            for (const id of ids) writeSnooze.run(id, snoozedUntil, snoozedAt);
            // A parked thread comes back to Next Action, not to an old mark.
            return blockedMarks.remove(ids);
          })();
          bb.rpc.experimental_invalidate([
            GTD_TAGS.lifecycle,
            ...(unblocked ? [GTD_TAGS.blocked] : []),
          ]);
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
      async listAutoSettle() {
        return { overrides: readAutoSettleRecord() };
      },
      async setAutoSettle({ threadId, behavior }) {
        if (behavior === "never") {
          writeAutoSettle.run(threadId, behavior, Date.now());
        } else {
          deleteAutoSettle.run(threadId);
        }
        bb.rpc.experimental_invalidate([GTD_TAGS.autoSettle]);
        return { ok: true as const, threadId, behavior };
      },
      async listGroups() {
        return { groups: readAllGroups() };
      },
      async createGroup({ name, icon, threadIds }) {
        const now = Date.now();
        const id = `grp_${randomUUID().slice(0, 12)}`;
        const resolvedIcon = normalizeGroupIcon(icon);
        const uniqueThreads = [...new Set(threadIds ?? [])];
        db.transaction(() => {
          insertGroup.run(id, name, resolvedIcon, 0, now, now);
          for (const threadId of uniqueThreads) {
            upsertGroupMember.run(threadId, id, now);
          }
        })();
        bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
        const groups = readAllGroups();
        const group = groups.find((entry) => entry.id === id) ?? {
          id,
          name,
          icon: resolvedIcon,
          collapsed: false,
          createdAt: now,
          updatedAt: now,
          threadIds: uniqueThreads,
        };
        return { group, groups };
      },
      async updateGroup({ groupId, name, icon, collapsed }) {
        const existing = selectGroupById.get(groupId) as ThreadGroupDbRow | undefined;
        if (existing === undefined) {
          return { group: null, groups: readAllGroups() };
        }
        const now = Date.now();
        const nextName = name ?? existing.name;
        const nextIcon =
          icon !== undefined ? normalizeGroupIcon(icon) : normalizeGroupIcon(existing.icon);
        const nextCollapsed = collapsed !== undefined ? (collapsed ? 1 : 0) : existing.collapsed;
        updateGroupStmt.run(nextName, nextIcon, nextCollapsed, now, groupId);
        bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
        const groups = readAllGroups();
        return {
          group: groups.find((entry) => entry.id === groupId) ?? null,
          groups,
        };
      },
      async deleteGroup({ groupId }) {
        const deleted = db.transaction(() => {
          deleteGroupMembersByGroup.run(groupId);
          return deleteGroupStmt.run(groupId).changes > 0;
        })();
        if (deleted) {
          bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
        }
        return { ok: deleted, groups: readAllGroups() };
      },
      async addThreadsToGroup({ groupId, threadIds }) {
        const existing = selectGroupById.get(groupId) as ThreadGroupDbRow | undefined;
        if (existing === undefined) {
          return { ok: false, groups: readAllGroups() };
        }
        const now = Date.now();
        const uniqueThreads = [...new Set(threadIds)];
        db.transaction(() => {
          for (const threadId of uniqueThreads) {
            upsertGroupMember.run(threadId, groupId, now);
          }
          updateGroupStmt.run(
            existing.name,
            normalizeGroupIcon(existing.icon),
            existing.collapsed,
            now,
            groupId,
          );
        })();
        bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
        return { ok: true, groups: readAllGroups() };
      },
      async removeThreadsFromGroup({ threadIds }) {
        const uniqueThreads = [...new Set(threadIds)];
        const removed = db.transaction(() => {
          let changes = 0;
          for (const threadId of uniqueThreads) {
            changes += deleteGroupMember.run(threadId).changes;
          }
          return changes > 0;
        })();
        if (removed) {
          bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
        }
        return { ok: removed, groups: readAllGroups() };
      },
      async listBlocked() {
        return { marks: blockedMarks.list() };
      },
      async clearBlocked({ threadId }) {
        blockedMarks.clear(threadId);
        return { marks: blockedMarks.list() };
      },
      threadModels: ({ keys }) => threadModels(keys),
      async nextActionThread({ excludeThreadId }) {
        const [threads, automationIds] = await Promise.all([
          fetchActiveSweepThreads(bb),
          automationThreads.read(),
        ]);
        const snoozeByThreadId = new Map(readAll().map((row) => [row.threadId, row]));
        const threadId = selectNextActionThread(threads, {
          now: Date.now(),
          snoozeByThreadId,
          automationIds: new Set(automationIds),
          blockedIds: readBlockedIds(),
          ...(excludeThreadId === undefined ? {} : { excludeThreadId }),
        });
        return { threadId };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Snooze, group, auto-settle, and label threads for the GTD Sidebar, an action-oriented sidebar that groups threads by who can act next.",
    },
  );

  // Auto-group newly forked or child threads with their parent when enabled.
  bb.events.on("thread.created", async ({ thread }) => {
    const currentSettings = await settings.get();
    if (!currentSettings.enableThreadGroups) return;
    const parentId = thread.parentThreadId ?? thread.sourceThreadId;
    if (!parentId || parentId === thread.id) return;
    const parentMembership = selectMemberGroup.get(parentId) as { group_id: string } | undefined;
    if (parentMembership === undefined) return;
    if (
      insertGroupMemberIfAbsent.run(thread.id, parentMembership.group_id, Date.now()).changes > 0
    ) {
      bb.rpc.experimental_invalidate([GTD_TAGS.groups]);
    }
  });

  // Manually un-settling (unarchiving) a thread opts it out of future
  // auto-settle sweeps so the background sweep never re-settles it. Users can
  // still opt back in per thread with Auto-settle → Default.
  bb.events.on("thread.unarchived", ({ thread }) => {
    if (thread.visibility === "hidden") return;
    if (optOutAutoSettle.run(thread.id, Date.now()).changes > 0) {
      bb.rpc.experimental_invalidate([GTD_TAGS.autoSettle]);
    }
  });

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

  const autoSettle = createAutoSettleService({
    bb,
    readConfig: async () => ({
      idleDays: parseAutoSettleIdleDays((await settings.get()).autoSettleIdleDays),
    }),
    readSnoozes: readAll,
    readAutoSettleOverrides: readAutoSettleMap,
    readBlockedIds,
  });
  bb.background.service("auto-settle", autoSettle.service);

  bb.cli.register(
    defineCli({
      name: "gtd-sidebar",
      summary: "Manage GTD Sidebar threads.",
      usageErrorExitCode: 2,
      commands: {
        rename: renameCommand,
        shelve: shelveCommand,
        blocked: blockedCommand(bb, blockedMarks),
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
