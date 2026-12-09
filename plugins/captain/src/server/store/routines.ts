import {
  ROUTINE_RUNS_KEPT,
  ROUTINES_PER_CAPTAIN,
  type Routine,
  type RoutineFields,
  type RoutineRun,
  type Schedule,
} from "../../contract/routines.ts";
import { Refusal, type Blocker } from "../output.ts";
import type { Database } from "./migrations.ts";

/** Automations work retried each maintenance pass. */
export type Cleanup =
  | {
      key: string;
      kind: "delete";
      projectId: string;
      automationId: string;
      /** The routine Captain made it for: a retry deletes it only while it still runs Captain's script for this id. */
      routineId: string | null;
      lastError: string | null;
    }
  | { key: string; kind: "repair"; routineId: string; lastError: string | null };

export type RoutineDefaultSeed = {
  defaultKey: string;
  seededHash: string;
};

type RoutineRecord = {
  seq: number;
  id: string;
  captain_id: string;
  name: string;
  instruction: string;
  schedule: string;
  automation_id: string | null;
  created_at: number;
  updated_at: number;
  fired_at: number | null;
  delivered_at: number | null;
  default_key: string | null;
  seeded_hash: string | null;
};
type CleanupRecord = {
  key: string;
  kind: "delete" | "repair";
  project_id: string | null;
  automation_id: string | null;
  routine_id: string | null;
  last_error: string | null;
  created_at: number;
};
type RoutineRunRecord = {
  id: number;
  routine_id: string;
  trigger: RoutineRun["trigger"];
  automation_run_id: string | null;
  status: RoutineRun["status"];
  reason: string | null;
  at: number;
};

function toRoutine(row: RoutineRecord): Routine {
  return {
    id: row.id,
    captainId: row.captain_id,
    name: row.name,
    instruction: row.instruction,
    schedule: JSON.parse(row.schedule) as Schedule,
    automationId: row.automation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    firedAt: row.fired_at,
    deliveredAt: row.delivered_at,
  };
}

function toCleanup(row: CleanupRecord): Cleanup {
  return row.kind === "delete"
    ? {
        key: row.key,
        kind: "delete",
        projectId: row.project_id ?? "",
        automationId: row.automation_id ?? "",
        routineId: row.routine_id,
        lastError: row.last_error,
      }
    : {
        key: row.key,
        kind: "repair",
        routineId: row.routine_id ?? "",
        lastError: row.last_error,
      };
}

function toRoutineRun(row: RoutineRunRecord): RoutineRun {
  return {
    id: row.id,
    routineId: row.routine_id,
    trigger: row.trigger,
    ...(row.automation_run_id === null ? {} : { automationRunId: row.automation_run_id }),
    status: row.status,
    reason: row.reason,
    at: row.at,
  };
}

function nameBlocker(
  db: Database,
  captainId: string,
  name: string,
  exceptId: string | null,
  blockers: Blocker[],
): void {
  const taken = db
    .prepare<[string, string], { id: string }>(
      "SELECT id FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE",
    )
    .get(captainId, name);
  if (taken !== undefined && taken.id !== exceptId) {
    blockers.push({
      reason: `routine ${taken.id} is already named ${JSON.stringify(name)}`,
      fix: "pick another --name, or update that routine",
    });
  }
}

function deleteRoutineRows(db: Database, id: string): void {
  db.transaction(() => {
    db.prepare("DELETE FROM routine_runs WHERE routine_id = ?").run(id);
    db.prepare("DELETE FROM routine_tests WHERE routine_id = ?").run(id);
    db.prepare("DELETE FROM routine_cleanup WHERE kind = 'repair' AND routine_id = ?").run(id);
    db.prepare("DELETE FROM routines WHERE id = ?").run(id);
  })();
}

function addCleanupRow(
  db: Database,
  cleanup:
    | { kind: "delete"; projectId: string; automationId: string; routineId: string }
    | { kind: "repair"; routineId: string },
  error: string,
  at: number,
): string {
  const key =
    cleanup.kind === "delete" ? `delete:${cleanup.automationId}` : `repair:${cleanup.routineId}`;
  db.prepare(
    `INSERT INTO routine_cleanup (key, kind, project_id, automation_id, routine_id, last_error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET last_error = excluded.last_error`,
  ).run(
    key,
    cleanup.kind,
    cleanup.kind === "delete" ? cleanup.projectId : null,
    cleanup.kind === "delete" ? cleanup.automationId : null,
    cleanup.routineId,
    error,
    at,
  );
  return key;
}

export function routinesTables(db: Database) {
  const selectRoutine = db.prepare<[string], RoutineRecord>("SELECT * FROM routines WHERE id = ?");

  return {
    routine(id: string): Routine | null {
      const row = selectRoutine.get(id.trim().toLowerCase());
      return row === undefined ? null : toRoutine(row);
    },
    /** A Captain's routine by id or by name, case-insensitive. */
    findRoutine(captainId: string, address: string): Routine | null {
      const wanted = address.trim();
      const row =
        db
          .prepare<[string, string], RoutineRecord>(
            "SELECT * FROM routines WHERE captain_id = ? AND id = ?",
          )
          .get(captainId, wanted.toLowerCase()) ??
        db
          .prepare<[string, string], RoutineRecord>(
            "SELECT * FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE",
          )
          .get(captainId, wanted);
      return row === undefined ? null : toRoutine(row);
    },
    /** A Captain's routines in the order they were made. */
    routinesOf(captainId: string): Routine[] {
      return db
        .prepare<[string], RoutineRecord>(
          "SELECT * FROM routines WHERE captain_id = ? ORDER BY seq",
        )
        .all(captainId)
        .map(toRoutine);
    },
    allRoutines(): Routine[] {
      return db
        .prepare<[], RoutineRecord>("SELECT * FROM routines ORDER BY seq")
        .all()
        .map(toRoutine);
    },
    /** A Captain's routines with their default-seed metadata, in creation order. */
    routineSeedsOf(
      captainId: string,
    ): { routine: Routine; defaultKey: string | null; seededHash: string | null }[] {
      return db
        .prepare<[string], RoutineRecord>(
          "SELECT * FROM routines WHERE captain_id = ? ORDER BY seq",
        )
        .all(captainId)
        .map((row) => ({
          routine: toRoutine(row),
          defaultKey: row.default_key,
          seededHash: row.seeded_hash,
        }));
    },
    /** Stamp or clear default-seed tracking without disturbing `updated_at`. */
    setRoutineDefaultSeed(id: string, defaultKey: string | null, seededHash: string | null): void {
      db.prepare("UPDATE routines SET default_key = ?, seeded_hash = ? WHERE id = ?").run(
        defaultKey,
        seededHash,
        id,
      );
    },
    /**
     * Insert a routine under the next id, `r1`, `r2`, …, with no automation
     * yet. Refuses past `ROUTINES_PER_CAPTAIN` or on a name the Captain uses.
     */
    createRoutine(
      fields: RoutineFields & { captainId: string; at: number; defaultSeed?: RoutineDefaultSeed },
    ): Routine {
      return db.transaction(() => {
        const blockers: Blocker[] = [];
        const { count } = db
          .prepare<[string], { count: number }>(
            "SELECT COUNT(*) AS count FROM routines WHERE captain_id = ?",
          )
          .get(fields.captainId) ?? { count: 0 };
        if (count >= ROUTINES_PER_CAPTAIN) {
          blockers.push({
            reason: `a Captain has at most ${ROUTINES_PER_CAPTAIN} routines`,
            fix: "bb captain routine remove <id> first",
          });
        }
        nameBlocker(db, fields.captainId, fields.name, null, blockers);
        if (blockers.length > 0) throw new Refusal(blockers);
        const { seq } = db
          .prepare<[], { seq: number | null }>(
            "SELECT seq FROM sqlite_sequence WHERE name = 'routines'",
          )
          .get() ?? { seq: null };
        const next = (seq ?? 0) + 1;
        const id = `r${next}`;
        db.prepare(
          `INSERT INTO routines
             (seq, id, captain_id, name, instruction, schedule, created_at, updated_at, default_key, seeded_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          next,
          id,
          fields.captainId,
          fields.name,
          fields.instruction,
          JSON.stringify(fields.schedule),
          fields.at,
          fields.at,
          fields.defaultSeed?.defaultKey ?? null,
          fields.defaultSeed?.seededHash ?? null,
        );
        return toRoutine(selectRoutine.get(id) as RoutineRecord);
      })();
    },
    /** Change a routine's fields or automation; refuses a name another routine uses. */
    updateRoutine(
      id: string,
      patch: Partial<RoutineFields> & {
        automationId?: string | null;
        defaultKey?: string | null;
        seededHash?: string | null;
      },
      at: number,
    ): Routine {
      return db.transaction(() => {
        const row = selectRoutine.get(id);
        if (row === undefined)
          throw new Refusal([{ reason: `no routine ${id}`, fix: "bb captain routine list" }]);
        const current = toRoutine(row);
        if (patch.name !== undefined) {
          const blockers: Blocker[] = [];
          nameBlocker(db, current.captainId, patch.name, id, blockers);
          if (blockers.length > 0) throw new Refusal(blockers);
        }
        const next = { ...current, ...patch };
        // A default refresh updates `seededHash` (and `defaultKey` when adopting) alongside `instruction`;
        // a user body edit clears default tracking.
        const bodyEdited =
          patch.instruction !== undefined &&
          patch.instruction.trim() !== current.instruction.trim() &&
          patch.seededHash === undefined;
        const defaultKey =
          patch.defaultKey !== undefined ? patch.defaultKey : bodyEdited ? null : row.default_key;
        const seededHash =
          patch.seededHash !== undefined ? patch.seededHash : bodyEdited ? null : row.seeded_hash;
        db.prepare(
          `UPDATE routines SET name = ?, instruction = ?, schedule = ?, automation_id = ?,
             updated_at = ?, default_key = ?, seeded_hash = ? WHERE id = ?`,
        ).run(
          next.name,
          next.instruction,
          JSON.stringify(next.schedule),
          next.automationId,
          at,
          defaultKey,
          seededHash,
          id,
        );
        return toRoutine(selectRoutine.get(id) as RoutineRecord);
      })();
    },
    /** Delete a routine and its runs. */
    deleteRoutine(id: string): void {
      deleteRoutineRows(db, id);
    },
    /** Record one delivery, keeping the newest `ROUTINE_RUNS_KEPT` per routine. */
    recordRoutineRun(run: Omit<RoutineRun, "id">, trackSchedule = true): RoutineRun {
      return db.transaction(() => {
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO routine_runs (routine_id, trigger, status, reason, at, automation_run_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            run.routineId,
            run.trigger,
            run.status,
            run.reason,
            run.at,
            run.automationRunId ?? null,
          );
        if (run.trigger === "schedule" && trackSchedule) {
          const delivered = run.status === "sent" || run.status === "queued";
          db.prepare(
            `UPDATE routines SET fired_at = MAX(COALESCE(fired_at, 0), ?),
               delivered_at = CASE WHEN ? THEN MAX(COALESCE(delivered_at, 0), ?) ELSE delivered_at END
             WHERE id = ?`,
          ).run(run.at, delivered ? 1 : 0, run.at, run.routineId);
        }
        db.prepare(
          `DELETE FROM routine_runs WHERE routine_id = ? AND id NOT IN (
             SELECT id FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?)`,
        ).run(run.routineId, run.routineId, ROUTINE_RUNS_KEPT);
        return { ...run, id: Number(lastInsertRowid) };
      })();
    },
    /** A routine's runs, newest fire first. */
    routineRuns(routineId: string, limit: number = ROUTINE_RUNS_KEPT): RoutineRun[] {
      return db
        .prepare<[string, number], RoutineRunRecord>(
          "SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?",
        )
        .all(routineId, limit)
        .map(toRoutineRun);
    },
    /** Look up a Test by Automations ID within the routine's retained history. */
    routineTestResult(routineId: string, runId: string): RoutineRun | null {
      const row = db
        .prepare<[string, string], RoutineRunRecord>(
          `SELECT * FROM routine_runs WHERE routine_id = ? AND automation_run_id = ?
           AND trigger = 'test' ORDER BY at DESC, id DESC LIMIT 1`,
        )
        .get(routineId, runId);
      return row === undefined ? null : toRoutineRun(row);
    },
  };
}

export function routineMaintenanceTables(db: Database) {
  return {
    /** A test run Captain started, so its fire is told apart from a scheduled one. */
    addTestRun(runId: string, routineId: string, at: number): void {
      db.prepare(
        "INSERT INTO routine_tests (run_id, routine_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      ).run(runId, routineId, at);
    },
    /** Claim a test run once; also drops claims older than `staleBefore`. */
    takeTestRun(runId: string, staleBefore: number): boolean {
      return db.transaction(() => {
        const taken = db.prepare("DELETE FROM routine_tests WHERE run_id = ?").run(runId).changes;
        db.prepare("DELETE FROM routine_tests WHERE at < ?").run(staleBefore);
        return taken === 1;
      })();
    },
    /** Queue Automations work to retry; a second add of the same key keeps one row. */
    addCleanup(
      cleanup:
        | { kind: "delete"; projectId: string; automationId: string; routineId: string }
        | { kind: "repair"; routineId: string },
      error: string,
      at: number,
    ): string {
      return addCleanupRow(db, cleanup, error, at);
    },
    /**
     * Retire a routine: record the intent to delete its automation and delete
     * the routine in one transaction, so an interruption leaves either both
     * or neither. Returns the cleanup key, or null with no automation.
     */
    retireRoutine(
      routineId: string,
      deletion: { projectId: string; automationId: string } | null,
      at: number,
    ): string | null {
      return db.transaction(() => {
        const key =
          deletion === null
            ? null
            : addCleanupRow(db, { kind: "delete", ...deletion, routineId }, "pending", at);
        deleteRoutineRows(db, routineId);
        return key;
      })();
    },
    /** Whether a delete of this routine's automation is still queued; repair must not undo it. */
    deletePending(routineId: string, automationId: string): boolean {
      return (
        db
          .prepare<[string, string], { n: number }>(
            "SELECT COUNT(*) AS n FROM routine_cleanup WHERE kind = 'delete' AND routine_id = ? AND automation_id = ?",
          )
          .get(routineId, automationId)?.n !== 0
      );
    },
    cleanups(): Cleanup[] {
      return db
        .prepare<[], CleanupRecord>("SELECT * FROM routine_cleanup ORDER BY created_at, key")
        .all()
        .map(toCleanup);
    },
    removeCleanup(key: string): void {
      db.prepare("DELETE FROM routine_cleanup WHERE key = ?").run(key);
    },
    setCleanupError(key: string, error: string): void {
      db.prepare("UPDATE routine_cleanup SET last_error = ? WHERE key = ?").run(error, key);
    },
  };
}
