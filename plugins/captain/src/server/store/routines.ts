import {
  ROUTINE_RUNS_KEPT,
  ROUTINES_PER_CAPTAIN,
  type Routine,
  type RoutineFields,
  type RoutineRun,
  type Schedule,
} from "../../contract/routines.ts";
import { Refusal, type Blocker, refuseWith } from "../output.ts";
import { ensureColumns, type Database } from "./migrations.ts";
import { sqlOps } from "./references.ts";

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

export type RoutineDefaultSeed = { defaultKey: string; seededHash: string };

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

const RUN_COLS = `wake_id AS wakeId,outcome_state AS outcomeState,outcome_action AS outcomeAction,outcome_detail AS outcomeDetail,outcome_at AS outcomeAt,id, routine_id AS routineId, trigger, automation_run_id AS automationRunId, status, reason, at`;
type RawRun = Omit<RoutineRun, "automationRunId"> & { automationRunId: string | null };
type CleanupInput =
  | { kind: "delete"; projectId: string; automationId: string; routineId: string }
  | { kind: "repair"; routineId: string };

const toRoutine = (row: RawRoutine): Routine => ({
  ...row,
  schedule: JSON.parse(row.schedule) as Schedule,
});
const toCleanup = (r: RawCleanup): Cleanup =>
  r.kind === "delete"
    ? {
        key: r.key,
        kind: r.kind,
        projectId: r.projectId ?? "",
        automationId: r.automationId ?? "",
        routineId: r.routineId,
        lastError: r.lastError,
      }
    : { key: r.key, kind: r.kind, routineId: r.routineId ?? "", lastError: r.lastError };
const toRoutineRun = ({ automationRunId, ...rest }: RawRun): RoutineRun => ({
  ...rest,
  ...(automationRunId === null ? {} : { automationRunId }),
});

type Ops = ReturnType<typeof sqlOps>;

function nameBlocker(
  get: Ops["get"],
  captainId: string,
  name: string,
  exceptId: string | null,
  blockers: Blocker[],
) {
  const taken = get<{ id: string }>(
    "SELECT id FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE",
    [captainId, name],
  );
  if (taken !== undefined && taken.id !== exceptId) {
    blockers.push({
      reason: `routine ${taken.id} is already named ${JSON.stringify(name)}`,
      fix: "pick another --name, or update that routine",
    });
  }
}

function deleteRows(db: Database, run: Ops["run"], id: string): void {
  db.transaction(() => {
    for (const sql of [
      "DELETE FROM routine_runs WHERE routine_id = ?",
      "DELETE FROM routine_tests WHERE routine_id = ?",
      "DELETE FROM routine_cleanup WHERE kind = 'repair' AND routine_id = ?",
      "DELETE FROM routines WHERE id = ?",
    ])
      run(sql, [id]);
  })();
}

function addCleanupRow(run: Ops["run"], c: CleanupInput, error: string, at: number): string {
  const key = c.kind === "delete" ? `delete:${c.automationId}` : `repair:${c.routineId}`;
  run(
    `INSERT INTO routine_cleanup (key, kind, project_id, automation_id, routine_id, last_error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET last_error = excluded.last_error`,
    [
      key,
      c.kind,
      c.kind === "delete" ? c.projectId : null,
      c.kind === "delete" ? c.automationId : null,
      c.routineId,
      error,
      at,
    ],
  );
  return key;
}

export function routinesTables(db: Database) {
  ensureColumns(db, "routines", ["origin_default_key TEXT"]);
  db.exec(`UPDATE routines SET origin_default_key=default_key WHERE origin_default_key IS NULL AND default_key IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS routine_origin AFTER INSERT ON routines WHEN NEW.default_key IS NOT NULL BEGIN UPDATE routines SET origin_default_key=NEW.default_key WHERE id=NEW.id; END;
CREATE TRIGGER IF NOT EXISTS routine_seed AFTER UPDATE OF default_key ON routines WHEN NEW.default_key IS NOT NULL AND NEW.origin_default_key IS NULL BEGIN UPDATE routines SET origin_default_key=NEW.default_key WHERE id=NEW.id; END;`);
  const { run, get, all } = sqlOps(db);
  const byIdSql = `SELECT ${ROUTINE_COLS} FROM routines WHERE id = ?`;

  return {
    routine(id: string): Routine | null {
      const row = get<RawRoutine>(byIdSql, [id.trim().toLowerCase()]);
      return row === undefined ? null : toRoutine(row);
    },
    findRoutine(captainId: string, address: string): Routine | null {
      const wanted = address.trim();
      const row =
        get<RawRoutine>(`SELECT ${ROUTINE_COLS} FROM routines WHERE captain_id = ? AND id = ?`, [
          captainId,
          wanted.toLowerCase(),
        ]) ??
        get<RawRoutine>(
          `SELECT ${ROUTINE_COLS} FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE`,
          [captainId, wanted],
        );
      return row === undefined ? null : toRoutine(row);
    },
    routinesOf: (captainId: string): Routine[] =>
      all<RawRoutine>(`SELECT ${ROUTINE_COLS} FROM routines WHERE captain_id = ? ORDER BY seq`, [
        captainId,
      ]).map(toRoutine),
    allRoutines: (): Routine[] =>
      all<RawRoutine>(`SELECT ${ROUTINE_COLS} FROM routines ORDER BY seq`).map(toRoutine),
    routineSeedsOf: (
      captainId: string,
    ): { routine: Routine; defaultKey: string | null; seededHash: string | null }[] =>
      all<RawRoutineWithSeed>(
        `SELECT ${ROUTINE_SEED_COLS} FROM routines WHERE captain_id = ? ORDER BY seq`,
        [captainId],
      ).map(({ defaultKey, seededHash, ...row }) => ({
        routine: toRoutine(row),
        defaultKey,
        seededHash,
      })),
    setRoutineDefaultSeed(id: string, defaultKey: string | null, seededHash: string | null): void {
      run("UPDATE routines SET default_key = ?, seeded_hash = ? WHERE id = ?", [
        defaultKey,
        seededHash,
        id,
      ]);
    },
    createRoutine(
      f: RoutineFields & { captainId: string; at: number; defaultSeed?: RoutineDefaultSeed },
    ): Routine {
      return db.transaction(() => {
        const blockers: Blocker[] = [];
        const count =
          get<{ count: number }>("SELECT COUNT(*) AS count FROM routines WHERE captain_id = ?", [
            f.captainId,
          ])?.count ?? 0;
        if (count >= ROUTINES_PER_CAPTAIN)
          blockers.push({
            reason: `a Captain has at most ${ROUTINES_PER_CAPTAIN} routines`,
            fix: "bb captain routine remove <id> first",
          });
        nameBlocker(get, f.captainId, f.name, null, blockers);
        if (blockers.length > 0) throw new Refusal(blockers);
        const next =
          (get<{ seq: number | null }>("SELECT seq FROM sqlite_sequence WHERE name = 'routines'")
            ?.seq ?? 0) + 1;
        const id = `r${next}`;
        run(
          `INSERT INTO routines (seq, id, captain_id, name, instruction, schedule, created_at, updated_at, default_key, seeded_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            next,
            id,
            f.captainId,
            f.name,
            f.instruction,
            JSON.stringify(f.schedule),
            f.at,
            f.at,
            f.defaultSeed?.defaultKey ?? null,
            f.defaultSeed?.seededHash ?? null,
          ],
        );
        return toRoutine(get<RawRoutine>(byIdSql, [id])!);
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
        const row = get<RawRoutineWithSeed>(
          `SELECT ${ROUTINE_SEED_COLS} FROM routines WHERE id = ?`,
          [id],
        );
        if (row === undefined) refuseWith(`no routine ${id}`, "bb captain routine list");
        const { defaultKey: existingKey, seededHash: existingHash, ...baseRow } = row;
        const current = toRoutine(baseRow);
        if (patch.name !== undefined) {
          const blockers: Blocker[] = [];
          nameBlocker(get, current.captainId, patch.name, id, blockers);
          if (blockers.length > 0) throw new Refusal(blockers);
        }
        const next = { ...current, ...patch };
        const bodyEdited =
          patch.instruction !== undefined &&
          patch.instruction.trim() !== current.instruction.trim() &&
          patch.seededHash === undefined;
        run(
          `UPDATE routines SET name = ?, instruction = ?, schedule = ?, automation_id = ?, updated_at = ?, default_key = ?, seeded_hash = ? WHERE id = ?`,
          [
            next.name,
            next.instruction,
            JSON.stringify(next.schedule),
            next.automationId,
            at,
            patch.defaultKey !== undefined ? patch.defaultKey : bodyEdited ? null : existingKey,
            patch.seededHash !== undefined ? patch.seededHash : bodyEdited ? null : existingHash,
            id,
          ],
        );
        return toRoutine(get<RawRoutine>(byIdSql, [id])!);
      })();
    },
    routineSource: routineSource.bind(null, get),
    deleteRoutine: (id: string): void => deleteRows(db, run, id),
    recordRoutineRun(
      r: Omit<RoutineRun, "id">,
      trackSchedule = true,
      wake: string | null = null,
    ): RoutineRun {
      return db.transaction(() => {
        const { lastInsertRowid } = run(
          "INSERT INTO routine_runs (routine_id, trigger, status, reason, at, automation_run_id,wake_id,wake_text) VALUES (?, ?, ?, ?, ?, ?,?,?)",
          [
            r.routineId,
            r.trigger,
            r.status,
            r.reason,
            r.at,
            r.automationRunId ?? null,
            r.wakeId ?? null,
            wake,
          ],
        );
        if (r.trigger === "schedule" && trackSchedule) {
          const delivered = r.status === "sent" || r.status === "queued";
          run(
            `UPDATE routines SET fired_at = MAX(COALESCE(fired_at, 0), ?),
               delivered_at = CASE WHEN ? THEN MAX(COALESCE(delivered_at, 0), ?) ELSE delivered_at END WHERE id = ?`,
            [r.at, delivered ? 1 : 0, r.at, r.routineId],
          );
        }
        run(
          "DELETE FROM routine_runs WHERE routine_id = ? AND NOT (wake_id IS NOT NULL AND outcome_state='pending' AND status IN ('sent','queued')) AND id NOT IN (SELECT id FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?)",
          [r.routineId, r.routineId, ROUTINE_RUNS_KEPT],
        );
        return {
          ...r,
          id: Number(lastInsertRowid),
          wakeId: r.wakeId ?? null,
          outcomeState: "pending" as const,
          outcomeAction: null,
          outcomeDetail: null,
          outcomeAt: null,
        };
      })();
    },
    routineRuns: (routineId: string, limit: number = ROUTINE_RUNS_KEPT): RoutineRun[] =>
      all<RawRun>(
        `SELECT ${RUN_COLS} FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?`,
        [routineId, limit],
      ).map(toRoutineRun),
    routineTestResult(routineId: string, runId: string): RoutineRun | null {
      const row = get<RawRun>(
        `SELECT ${RUN_COLS} FROM routine_runs WHERE routine_id = ? AND automation_run_id = ? AND trigger = 'test' ORDER BY at DESC, id DESC LIMIT 1`,
        [routineId, runId],
      );
      return row === undefined ? null : toRoutineRun(row);
    },
    addTestRun(runId: string, routineId: string, at: number): void {
      run(
        "INSERT INTO routine_tests (run_id, routine_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        [runId, routineId, at],
      );
    },
    takeTestRun: (runId: string, staleBefore: number): boolean =>
      db.transaction(() => {
        const taken = run("DELETE FROM routine_tests WHERE run_id = ?", [runId]).changes;
        run("DELETE FROM routine_tests WHERE at < ?", [staleBefore]);
        return taken === 1;
      })(),
    addCleanup: (cleanup: CleanupInput, error: string, at: number): string =>
      addCleanupRow(run, cleanup, error, at),
    retireRoutine: (
      routineId: string,
      deletion: { projectId: string; automationId: string } | null,
      at: number,
    ): string | null =>
      db.transaction(() => {
        const key =
          deletion === null
            ? null
            : addCleanupRow(run, { kind: "delete", ...deletion, routineId }, "pending", at);
        deleteRows(db, run, routineId);
        return key;
      })(),
    deletePending: (routineId: string, automationId: string): boolean =>
      get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM routine_cleanup WHERE kind = 'delete' AND routine_id = ? AND automation_id = ?",
        [routineId, automationId],
      )?.n !== 0,
    cleanups: (): Cleanup[] =>
      all<RawCleanup>(`SELECT ${CLEANUP_COLS} FROM routine_cleanup ORDER BY created_at, key`).map(
        toCleanup,
      ),
    removeCleanup(key: string): void {
      run("DELETE FROM routine_cleanup WHERE key = ?", [key]);
    },
    setCleanupError(key: string, error: string): void {
      run("UPDATE routine_cleanup SET last_error = ? WHERE key = ?", [error, key]);
    },
  };
}

function routineSource(get: Ops["get"], id: string) {
  const row = get<{ origin: string | null; current: string | null }>(
    "SELECT origin_default_key origin,default_key current FROM routines WHERE id=?",
    [id],
  );
  return {
    source: row?.origin ? ("default" as const) : ("custom" as const),
    edited: !!row?.origin && !row.current,
  };
}
