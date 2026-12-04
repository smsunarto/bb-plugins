import { MESSAGE_SEQ_NONE } from "./asks.ts";
import type { Database } from "./migrations.ts";

/**
 * A `bb captain migrate` claim, by the old Captain's thread id. `running` is
 * before the commit, where a failure rolls back; `rollback-failed` is a
 * rollback that could not turn an old routine back on; `committed` is after
 * the commit, where a rerun repeats only the hand-off; `done` is finished.
 */
export type MigrationState = "running" | "rollback-failed" | "committed" | "done";

export type MigrationRow = {
  oldId: string;
  token: string;
  state: MigrationState;
  newId: string | null;
  projectId: string | null;
  projectPath: string | null;
  startedAt: number;
  committedAt: number | null;
  finishedAt: number | null;
  firstMessageSentAt: number | null;
  failedStep: string | null;
  lastError: string | null;
  /** JSON of the new thread's first message: its settings, text, and send attempt. */
  firstMessage: string | null;
  /** Hand-off steps finished, in order; a rerun skips them. */
  stepsDone: string[];
  /** The old Captain's routines as the fence saw them: `id:updatedAt`, sorted. */
  routinesStamp: string | null;
};

/** One old routine automation behind the fence, and its disabled copy once made. */
export type MigrationRoutine = {
  routineId: string;
  oldAutomationId: string;
  wasEnabled: boolean;
  newAutomationId: string | null;
};

type MigrationRecord = {
  old_id: string;
  token: string;
  state: MigrationState;
  new_id: string | null;
  project_id: string | null;
  project_path: string | null;
  started_at: number;
  committed_at: number | null;
  finished_at: number | null;
  first_message_sent_at: number | null;
  failed_step: string | null;
  last_error: string | null;
  first_message: string | null;
  steps_done: string | null;
  routines_stamp: string | null;
};

/**
 * Every table whose rows belong to one Captain by `captain_id`, as migrate
 * moves them. `served_instructions` is moved for crew rows only: the old
 * Captain's own row is deleted first. Tables an older database lacks are skipped.
 */
export const CAPTAIN_KEYED_TABLES = [
  "captain_repos",
  "crew_roles",
  "asks",
  "notes",
  "last_seen",
  "crew_rules",
  "fallbacks",
  "served_instructions",
  "routines",
  "task_owners",
  "issue_threads",
  "crew_reports",
  "pending_adoptions",
] as const;

const toMigration = (row: MigrationRecord): MigrationRow => ({
  oldId: row.old_id,
  token: row.token,
  state: row.state,
  newId: row.new_id,
  projectId: row.project_id,
  projectPath: row.project_path,
  startedAt: row.started_at,
  committedAt: row.committed_at,
  finishedAt: row.finished_at,
  firstMessageSentAt: row.first_message_sent_at,
  failedStep: row.failed_step,
  lastError: row.last_error,
  firstMessage: row.first_message,
  stepsDone: row.steps_done === null ? [] : (JSON.parse(row.steps_done) as string[]),
  routinesStamp: row.routines_stamp,
});

const MARK_COLUMNS = {
  state: "state",
  newId: "new_id",
  projectId: "project_id",
  projectPath: "project_path",
  finishedAt: "finished_at",
  firstMessageSentAt: "first_message_sent_at",
  failedStep: "failed_step",
  lastError: "last_error",
  firstMessage: "first_message",
  routinesStamp: "routines_stamp",
} as const;

export type MigrationMarks = Partial<Pick<MigrationRow, keyof typeof MARK_COLUMNS>>;

export function migrationTables(db: Database) {
  const tableExists = (name: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;
  const countOf = (table: string, captainId: string) =>
    tableExists(table)
      ? (db
          .prepare<[string], { n: number }>(
            `SELECT COUNT(*) AS n FROM ${table} WHERE captain_id = ?`,
          )
          .get(captainId)?.n ?? 0)
      : 0;
  const read = (column: "old_id" | "new_id", id: string): MigrationRow | null => {
    const row = db
      .prepare<[string], MigrationRecord>(`SELECT * FROM captain_migrations WHERE ${column} = ?`)
      .get(id);
    return row === undefined ? null : toMigration(row);
  };

  const stampOf = (captainId: string): string =>
    db
      .prepare<[string], { id: string; updated_at: number }>(
        "SELECT id, updated_at FROM routines WHERE captain_id = ? ORDER BY id",
      )
      .all(captainId)
      .map((row) => `${row.id}:${row.updated_at}`)
      .join(",");

  return {
    migration: (oldId: string): MigrationRow | null => read("old_id", oldId),
    /** Whether any claim is still open; the dispatch hook returns at once when none is. */
    anyOpenMigration: (): boolean =>
      db.prepare("SELECT 1 FROM captain_migrations WHERE state != 'done' LIMIT 1").get() !==
      undefined,
    /** A Captain's routines and their revisions, as the commit compares them. */
    routinesStamp: stampOf,
    /** Record one finished hand-off step; repeating one is a no-op. */
    markMigrationStep(oldId: string, step: string): void {
      const claim = read("old_id", oldId);
      if (claim === null || claim.stepsDone.includes(step)) return;
      db.prepare("UPDATE captain_migrations SET steps_done = ? WHERE old_id = ?").run(
        JSON.stringify([...claim.stepsDone, step]),
        oldId,
      );
    },
    /** The claim that made this Captain, if migrate made it. */
    migrationTo: (newId: string): MigrationRow | null => read("new_id", newId),
    /** Take the claim for an old Captain; false when another run already holds one. */
    claimMigration(oldId: string, token: string, at: number): boolean {
      return (
        db
          .prepare(
            `INSERT INTO captain_migrations (old_id, token, state, started_at)
             VALUES (?, ?, 'running', ?) ON CONFLICT (old_id) DO NOTHING`,
          )
          .run(oldId, token, at).changes === 1
      );
    },
    /** Move a claim from a run that is gone to this one; false when another run took it first. */
    takeOverMigration(oldId: string, from: string, to: string): boolean {
      return (
        db
          .prepare("UPDATE captain_migrations SET token = ? WHERE old_id = ? AND token = ?")
          .run(to, oldId, from).changes === 1
      );
    },
    markMigration(oldId: string, marks: MigrationMarks): void {
      for (const [key, column] of Object.entries(MARK_COLUMNS)) {
        const value = marks[key as keyof typeof MARK_COLUMNS];
        if (value === undefined) continue;
        db.prepare(`UPDATE captain_migrations SET ${column} = ? WHERE old_id = ?`).run(
          value,
          oldId,
        );
      }
    },
    /** Drop a claim and its fence: the old Captain is free to migrate again. */
    releaseMigration(oldId: string): void {
      db.transaction(() => {
        db.prepare("DELETE FROM captain_migration_routines WHERE old_id = ?").run(oldId);
        db.prepare("DELETE FROM captain_migrations WHERE old_id = ?").run(oldId);
      })();
    },
    migrationRoutines(oldId: string): MigrationRoutine[] {
      return db
        .prepare<
          [string],
          {
            routine_id: string;
            old_automation_id: string;
            was_enabled: number;
            new_automation_id: string | null;
          }
        >("SELECT * FROM captain_migration_routines WHERE old_id = ? ORDER BY rowid")
        .all(oldId)
        .map((row) => ({
          routineId: row.routine_id,
          oldAutomationId: row.old_automation_id,
          wasEnabled: row.was_enabled === 1,
          newAutomationId: row.new_automation_id,
        }));
    },
    /** Record an old automation and whether it was on, before it is disabled. */
    fenceRoutine(oldId: string, routine: Omit<MigrationRoutine, "newAutomationId">): void {
      db.prepare(
        `INSERT INTO captain_migration_routines (old_id, routine_id, old_automation_id, was_enabled)
         VALUES (?, ?, ?, ?) ON CONFLICT (old_id, routine_id) DO NOTHING`,
      ).run(oldId, routine.routineId, routine.oldAutomationId, routine.wasEnabled ? 1 : 0);
    },
    setRoutineCopy(oldId: string, routineId: string, newAutomationId: string | null): void {
      db.prepare(
        "UPDATE captain_migration_routines SET new_automation_id = ? WHERE old_id = ? AND routine_id = ?",
      ).run(newAutomationId, oldId, routineId);
    },
    /** How many rows each Captain-keyed table holds for a Captain, as the dry run prints them. */
    captainRowCounts(captainId: string): Record<string, number> {
      const counts: Record<string, number> = {};
      for (const table of CAPTAIN_KEYED_TABLES) counts[table] = countOf(table, captainId);
      counts["served_instructions"] = Math.max(
        0,
        (counts["served_instructions"] ?? 0) -
          (db
            .prepare<[string], { n: number }>(
              "SELECT COUNT(*) AS n FROM served_instructions WHERE thread_id = ?",
            )
            .get(captainId)?.n ?? 0),
      );
      return counts;
    },
    /**
     * The commit: hand every row of the old Captain to the new one in one
     * transaction, and move the claim to `committed`. The new `captains` row,
     * the old one archived with `migrated_to`, each Captain-keyed table, the
     * icon, the seeded-default notices, and each fenced routine pointed at its
     * copy (null when none was made) with its old automation queued for an
     * owned-only delete. Throws, changing nothing, when `token` lost the claim.
     */
    commitMigration(args: {
      oldId: string;
      token: string;
      newId: string;
      projectId: string;
      oldProjectId: string;
      at: number;
    }): void {
      const { oldId, newId, at } = args;
      db.transaction(() => {
        const claim = read("old_id", oldId);
        if (claim?.token !== args.token || claim.state !== "running") {
          throw new Error(`the migration claim on ${oldId} is no longer this run's`);
        }
        // The fence refuses routine edits; this catches any write that went around it.
        if (claim.routinesStamp !== null && claim.routinesStamp !== stampOf(oldId)) {
          throw new Error("the old Captain's routines changed during the migration");
        }
        const old = db
          .prepare<[string], { name: string }>("SELECT name FROM captains WHERE thread_id = ?")
          .get(oldId);
        if (old === undefined) throw new Error(`no Captain ${oldId} to migrate`);
        db.prepare(
          `INSERT INTO captains (thread_id, name, home_project_id, created_at, own_project,
             merge_task_key, dream_task_key)
           SELECT ?, name, ?, created_at, 1, merge_task_key, dream_task_key
           FROM captains WHERE thread_id = ?`,
        ).run(newId, args.projectId, oldId);
        db.prepare(
          `UPDATE captains SET archived_at = COALESCE(archived_at, ?), migrated_to = ?
           WHERE thread_id = ?`,
        ).run(at, newId, oldId);
        db.prepare("DELETE FROM served_instructions WHERE thread_id = ?").run(oldId);
        for (const table of CAPTAIN_KEYED_TABLES) {
          if (!tableExists(table)) continue;
          // `OR REPLACE`: a row the new thread already holds under the same key gives way.
          db.prepare(`UPDATE OR REPLACE ${table} SET captain_id = ? WHERE captain_id = ?`).run(
            newId,
            oldId,
          );
        }
        // Seqs point into the old conversation, which the new thread lacks; null would
        // link a row to the new thread's next message, so each reads as linked to none.
        db.prepare("UPDATE asks SET message_seq = ? WHERE captain_id = ?").run(
          MESSAGE_SEQ_NONE,
          newId,
        );
        if (tableExists("notes")) {
          db.prepare("UPDATE notes SET message_seq = ? WHERE captain_id = ?").run(
            MESSAGE_SEQ_NONE,
            newId,
          );
        }
        db.prepare("UPDATE OR REPLACE captain_icons SET thread_id = ? WHERE thread_id = ?").run(
          newId,
          oldId,
        );
        db.prepare(
          `INSERT OR IGNORE INTO notices (key, first_seen, sent_at)
           SELECT 'default-routine:' || ? || substr(key, length('default-routine:' || ?) + 1),
             first_seen, sent_at
           FROM notices WHERE key LIKE 'default-routine:' || ? || ':%'`,
        ).run(newId, oldId, oldId);
        const fenced = this.migrationRoutines(oldId);
        // A routine whose automation was gone or not Captain's at the fence gets a new one from
        // maintenance in the new project; the old one is never touched.
        const placeholders = fenced.map(() => "?").join(", ");
        db.prepare(
          `UPDATE routines SET automation_id = NULL, updated_at = ?
           WHERE captain_id = ? AND automation_id IS NOT NULL
           ${fenced.length > 0 ? `AND id NOT IN (${placeholders})` : ""}`,
        ).run(at, newId, ...fenced.map((routine) => routine.routineId));
        for (const routine of fenced) {
          db.prepare("UPDATE routines SET automation_id = ?, updated_at = ? WHERE id = ?").run(
            routine.newAutomationId,
            at,
            routine.routineId,
          );
          db.prepare(
            `INSERT INTO routine_cleanup (key, kind, project_id, automation_id, routine_id, last_error, created_at)
             VALUES (?, 'delete', ?, ?, ?, NULL, ?) ON CONFLICT (key) DO NOTHING`,
          ).run(
            `delete:${routine.oldAutomationId}`,
            args.oldProjectId,
            routine.oldAutomationId,
            routine.routineId,
            at,
          );
        }
        db.prepare(
          "UPDATE captain_migrations SET state = 'committed', committed_at = ? WHERE old_id = ?",
        ).run(at, oldId);
      })();
    },
  };
}
