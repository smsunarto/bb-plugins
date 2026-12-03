import { MESSAGE_SEQ_NONE } from "./asks.ts";
import type { Database } from "./migrations.ts";

/** One `bb captain migrate` run, by the old Captain's thread id; each mark is null until its step is done. */
export type MigrationRow = {
  oldId: string;
  newId: string | null;
  projectId: string | null;
  startedAt: number;
  driveCopiedAt: number | null;
  rewrittenAt: number | null;
  finishedAt: number | null;
};

/** A routine's automation as migrate hands it over to the new project. */
export type MigrationRoutine = {
  routineId: string;
  oldAutomationId: string;
  newAutomationId: string;
  enabled: boolean;
};

type MigrationRecord = {
  old_id: string;
  new_id: string | null;
  project_id: string | null;
  started_at: number;
  drive_copied_at: number | null;
  rewritten_at: number | null;
  finished_at: number | null;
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
  newId: row.new_id,
  projectId: row.project_id,
  startedAt: row.started_at,
  driveCopiedAt: row.drive_copied_at,
  rewrittenAt: row.rewritten_at,
  finishedAt: row.finished_at,
});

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

  return {
    migration(oldId: string): MigrationRow | null {
      const row = db
        .prepare<[string], MigrationRecord>("SELECT * FROM captain_migrations WHERE old_id = ?")
        .get(oldId);
      return row === undefined ? null : toMigration(row);
    },
    /** The run that made this Captain, if migrate made it. */
    migrationTo(newId: string): MigrationRow | null {
      const row = db
        .prepare<[string], MigrationRecord>("SELECT * FROM captain_migrations WHERE new_id = ?")
        .get(newId);
      return row === undefined ? null : toMigration(row);
    },
    startMigration(oldId: string, at: number): MigrationRow {
      db.prepare(
        "INSERT INTO captain_migrations (old_id, started_at) VALUES (?, ?) ON CONFLICT (old_id) DO NOTHING",
      ).run(oldId, at);
      return this.migration(oldId) as MigrationRow;
    },
    markMigration(
      oldId: string,
      marks: Partial<
        Pick<MigrationRow, "newId" | "projectId" | "driveCopiedAt" | "rewrittenAt" | "finishedAt">
      >,
    ): void {
      const columns = {
        newId: "new_id",
        projectId: "project_id",
        driveCopiedAt: "drive_copied_at",
        rewrittenAt: "rewritten_at",
        finishedAt: "finished_at",
      } as const;
      for (const [key, column] of Object.entries(columns)) {
        const value = marks[key as keyof typeof columns];
        if (value === undefined) continue;
        db.prepare(`UPDATE captain_migrations SET ${column} = ? WHERE old_id = ?`).run(
          value,
          oldId,
        );
      }
    },
    migrationRoutines(oldId: string): MigrationRoutine[] {
      return db
        .prepare<
          [string],
          {
            routine_id: string;
            old_automation_id: string;
            new_automation_id: string;
            enabled: number;
          }
        >("SELECT * FROM captain_migration_routines WHERE old_id = ? ORDER BY rowid")
        .all(oldId)
        .map((row) => ({
          routineId: row.routine_id,
          oldAutomationId: row.old_automation_id,
          newAutomationId: row.new_automation_id,
          enabled: row.enabled === 1,
        }));
    },
    putMigrationRoutine(oldId: string, routine: MigrationRoutine): void {
      db.prepare(
        `INSERT INTO captain_migration_routines
           (old_id, routine_id, old_automation_id, new_automation_id, enabled)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (old_id, routine_id) DO UPDATE SET enabled = excluded.enabled`,
      ).run(
        oldId,
        routine.routineId,
        routine.oldAutomationId,
        routine.newAutomationId,
        routine.enabled ? 1 : 0,
      );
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
     * Hand every row of the old Captain to the new one in one transaction: the
     * new `captains` row, the old one archived with `migrated_to`, each
     * Captain-keyed table, the icon, the seeded-default notices, and each
     * routine's new automation with the old one queued for deletion.
     */
    rewriteCaptain(args: {
      oldId: string;
      newId: string;
      projectId: string;
      oldProjectId: string;
      routines: readonly MigrationRoutine[];
      at: number;
    }): void {
      const { oldId, newId, at } = args;
      db.transaction(() => {
        const old = db
          .prepare<[string], { name: string; created_at: number }>(
            "SELECT name, created_at FROM captains WHERE thread_id = ?",
          )
          .get(oldId);
        if (old === undefined) throw new Error(`no Captain ${oldId} to migrate`);
        db.prepare(
          `INSERT INTO captains (thread_id, name, home_project_id, created_at, own_project,
             merge_task_key, dream_task_key)
           SELECT ?, name, ?, created_at, 1, merge_task_key, dream_task_key
           FROM captains WHERE thread_id = ?
           ON CONFLICT (thread_id) DO UPDATE SET home_project_id = excluded.home_project_id,
             own_project = 1, archived_at = NULL`,
        ).run(newId, args.projectId, oldId);
        db.prepare(
          `UPDATE captains SET archived_at = COALESCE(archived_at, ?), migrated_to = ?
           WHERE thread_id = ?`,
        ).run(at, newId, oldId);
        db.prepare("DELETE FROM served_instructions WHERE thread_id = ?").run(oldId);
        for (const table of CAPTAIN_KEYED_TABLES) {
          if (!tableExists(table)) continue;
          // `OR REPLACE`: a row the new Captain already holds under the same key wins over none.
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
        for (const routine of args.routines) {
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
        db.prepare("UPDATE captain_migrations SET rewritten_at = ? WHERE old_id = ?").run(
          at,
          oldId,
        );
      })();
    },
  };
}
