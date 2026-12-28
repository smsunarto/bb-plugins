import { z } from "zod";
import { parseRole, type Role } from "../roles.ts";
import type { Database } from "./migrations.ts";
import { parseColumn, sqlOps } from "./references.ts";
import type { Round } from "./rounds.ts";

/**
 * A crew thread Captain asked bb for and has not seen yet. The row is written
 * before the request and goes once the thread is recorded or known not to come,
 * so a lost or late answer never leads to a second thread for one dispatch.
 */
export type CrewStart = {
  /** Also in the thread's `pluginMetadata.crew.start`, which is how a late thread is known. */
  id: string;
  captainId: string;
  taskId: string;
  taskKey: string;
  role: Role;
  startedAt: number;
  /** The newest rule in CREW.md at the request. */
  ruleId: number;
  /** The review round the thread was started for. */
  round: Round | null;
  /** The failed thread a rate-limit fallback replaces with it. */
  restarts: string | null;
  /** Why bb started nothing, when it said so only after Captain stopped waiting. */
  failure: string | null;
};

type Raw = Omit<CrewStart, "role" | "round"> & { role: string; round: string | null };

// Written by this module alone from a `Round`, so its shape is checked no further.
const roundSchema = z.custom<Round>((value) => typeof value === "object" && value !== null);

const COLS = `id, captain_id AS captainId, linear_issue_id AS taskId, linear_issue_key AS taskKey, role,
  started_at AS startedAt, rule_id AS ruleId, round_json AS round, restarts, failure`;

export function startTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS crew_starts (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    linear_issue_id TEXT NOT NULL,
    linear_issue_key TEXT NOT NULL,
    role TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    rule_id INTEGER NOT NULL,
    round_json TEXT,
    restarts TEXT,
    failure TEXT
  )`);
  const { run, all } = sqlOps(db);
  const toStart = (row: Raw): CrewStart[] => {
    const role = parseRole(row.role);
    return role === null ? [] : [{ ...row, role, round: parseColumn(row.round, roundSchema) }];
  };
  return {
    openStart: (s: Omit<CrewStart, "failure">): void => {
      run(
        `INSERT INTO crew_starts (id, captain_id, linear_issue_id, linear_issue_key, role, started_at, rule_id, round_json, restarts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          s.id,
          s.captainId,
          s.taskId,
          s.taskKey,
          s.role,
          s.startedAt,
          s.ruleId,
          s.round === null ? null : JSON.stringify(s.round),
          s.restarts,
        ],
      );
    },
    /** Every start not settled yet, oldest first, of one Captain or of all. */
    crewStarts: (captainId?: string): CrewStart[] =>
      (captainId === undefined
        ? all<Raw>(`SELECT ${COLS} FROM crew_starts ORDER BY started_at, rowid`)
        : all<Raw>(
            `SELECT ${COLS} FROM crew_starts WHERE captain_id = ? ORDER BY started_at, rowid`,
            [captainId],
          )
      ).flatMap(toStart),
    failStart: (id: string, failure: string): void => {
      run("UPDATE crew_starts SET failure = ? WHERE id = ?", [failure, id]);
    },
    settleStart: (id: string): boolean =>
      run("DELETE FROM crew_starts WHERE id = ?", [id]).changes > 0,
  };
}
