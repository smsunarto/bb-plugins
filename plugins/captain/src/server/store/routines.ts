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
      routineId: string | null;
      lastError: string | null;
    }
  | { key: string; kind: "repair"; routineId: string; lastError: string | null };

export type RoutineDefaultSeed = {
  defaultKey: string;
  seededHash: string;
};

const ROUTINE_COLS = `id, captain_id AS captainId, name, instruction, schedule,
  automation_id AS automationId, created_at AS createdAt, updated_at AS updatedAt,
  fired_at AS firedAt, delivered_at AS deliveredAt`;
const ROUTINE_SEED_COLS = `${ROUTINE_COLS}, default_key AS defaultKey, seeded_hash AS seededHash`;
type RawRoutine = Omit<Routine, "schedule"> & { schedule: string };
type RawRoutineWithSeed = RawRoutine & { defaultKey: string | null; seededHash: string | null };

const CLEANUP_COLS = `key, kind, project_id AS projectId, automation_id AS automationId,
  routine_id AS routineId, last_error AS lastError`;
type RawCleanup = {
  key: string;
  kind: "delete" | "repair";
  projectId: string | null;
  automationId: string | null;
  routineId: string | null;
  lastError: string | null;
};

const RUN_COLS = `id, routine_id AS routineId, trigger, automation_run_id AS automationRunId,
  status, reason, at`;
type RawRun = Omit<RoutineRun, "automationRunId"> & { automationRunId: string | null };

const toRoutine = (row: RawRoutine): Routine => ({
  ...row,
  schedule: JSON.parse(row.schedule) as Schedule,
});

const toCleanup = (row: RawCleanup): Cleanup =>
  row.kind === "delete"
    ? {
        key: row.key,
        kind: "delete",
        projectId: row.projectId ?? "",
        automationId: row.automationId ?? "",
        routineId: row.routineId,
        lastError: row.lastError,
      }
    : {
        key: row.key,
        kind: "repair",
        routineId: row.routineId ?? "",
        lastError: row.lastError,
      };

const toRoutineRun = ({ automationRunId, ...rest }: RawRun): RoutineRun => ({
  ...rest,
  ...(automationRunId === null ? {} : { automationRunId }),
});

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
  const selectRoutine = db.prepare<[string], RawRoutine>(
    `SELECT ${ROUTINE_COLS} FROM routines WHERE id = ?`,
  );
  const selectRoutineWithSeed = db.prepare<[string], RawRoutineWithSeed>(
    `SELECT ${ROUTINE_SEED_COLS} FROM routines WHERE id = ?`,
  );

  return {
    routine(id: string): Routine | null {
      const row = selectRoutine.get(id.trim().toLowerCase());
      return row === undefined ? null : toRoutine(row);
    },
    findRoutine(captainId: string, address: string): Routine | null {
      const wanted = address.trim();
      const row =
        db
          .prepare<[string, string], RawRoutine>(
            `SELECT ${ROUTINE_COLS} FROM routines WHERE captain_id = ? AND id = ?`,
          )
          .get(captainId, wanted.toLowerCase()) ??
        db
          .prepare<[string, string], RawRoutine>(
            `SELECT ${ROUTINE_COLS} FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE`,
          )
          .get(captainId, wanted);
      return row === undefined ? null : toRoutine(row);
    },
    routinesOf(captainId: string): Routine[] {
      return db
        .prepare<[string], RawRoutine>(
          `SELECT ${ROUTINE_COLS} FROM routines WHERE captain_id = ? ORDER BY seq`,
        )
        .all(captainId)
        .map(toRoutine);
    },
    allRoutines(): Routine[] {
      return db
        .prepare<[], RawRoutine>(`SELECT ${ROUTINE_COLS} FROM routines ORDER BY seq`)
        .all()
        .map(toRoutine);
    },
    routineSeedsOf(
      captainId: string,
    ): { routine: Routine; defaultKey: string | null; seededHash: string | null }[] {
      return db
        .prepare<[string], RawRoutineWithSeed>(
          `SELECT ${ROUTINE_SEED_COLS} FROM routines WHERE captain_id = ? ORDER BY seq`,
        )
        .all(captainId)
        .map(({ defaultKey, seededHash, ...row }) => ({
          routine: toRoutine(row),
          defaultKey,
          seededHash,
        }));
    },
    setRoutineDefaultSeed(id: string, defaultKey: string | null, seededHash: string | null): void {
      db.prepare("UPDATE routines SET default_key = ?, seeded_hash = ? WHERE id = ?").run(
        defaultKey,
        seededHash,
        id,
      );
    },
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
        return toRoutine(selectRoutine.get(id) as RawRoutine);
      })();
    },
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
        const row = selectRoutineWithSeed.get(id);
        if (row === undefined) {
          throw new Refusal([{ reason: `no routine ${id}`, fix: "bb captain routine list" }]);
        }
        const { defaultKey: existingKey, seededHash: existingHash, ...baseRow } = row;
        const current = toRoutine(baseRow);
        if (patch.name !== undefined) {
          const blockers: Blocker[] = [];
          nameBlocker(db, current.captainId, patch.name, id, blockers);
          if (blockers.length > 0) throw new Refusal(blockers);
        }
        const next = { ...current, ...patch };
        const bodyEdited =
          patch.instruction !== undefined &&
          patch.instruction.trim() !== current.instruction.trim() &&
          patch.seededHash === undefined;
        const defaultKey =
          patch.defaultKey !== undefined ? patch.defaultKey : bodyEdited ? null : existingKey;
        const seededHash =
          patch.seededHash !== undefined ? patch.seededHash : bodyEdited ? null : existingHash;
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
        return toRoutine(selectRoutine.get(id) as RawRoutine);
      })();
    },
    deleteRoutine(id: string): void {
      deleteRoutineRows(db, id);
    },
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
    routineRuns(routineId: string, limit: number = ROUTINE_RUNS_KEPT): RoutineRun[] {
      return db
        .prepare<[string, number], RawRun>(
          `SELECT ${RUN_COLS} FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(routineId, limit)
        .map(toRoutineRun);
    },
    routineTestResult(routineId: string, runId: string): RoutineRun | null {
      const row = db
        .prepare<[string, string], RawRun>(
          `SELECT ${RUN_COLS} FROM routine_runs WHERE routine_id = ? AND automation_run_id = ?
           AND trigger = 'test' ORDER BY at DESC, id DESC LIMIT 1`,
        )
        .get(routineId, runId);
      return row === undefined ? null : toRoutineRun(row);
    },
    addTestRun(runId: string, routineId: string, at: number): void {
      db.prepare(
        "INSERT INTO routine_tests (run_id, routine_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      ).run(runId, routineId, at);
    },
    takeTestRun(runId: string, staleBefore: number): boolean {
      return db.transaction(() => {
        const taken = db.prepare("DELETE FROM routine_tests WHERE run_id = ?").run(runId).changes;
        db.prepare("DELETE FROM routine_tests WHERE at < ?").run(staleBefore);
        return taken === 1;
      })();
    },
    addCleanup(
      cleanup:
        | { kind: "delete"; projectId: string; automationId: string; routineId: string }
        | { kind: "repair"; routineId: string },
      error: string,
      at: number,
    ): string {
      return addCleanupRow(db, cleanup, error, at);
    },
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
        .prepare<[], RawCleanup>(
          `SELECT ${CLEANUP_COLS} FROM routine_cleanup ORDER BY created_at, key`,
        )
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
