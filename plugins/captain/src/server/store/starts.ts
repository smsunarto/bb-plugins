import { z } from "zod";
import { parseRole, type Role } from "../../core/roles.ts";
import type { Database } from "./migrations.ts";
import { parseColumn, sqlOps } from "./references.ts";
import type { Round } from "./rounds.ts";

/** Far past bb's own 75 s wait for an answer, and what its server may still do after that. */
export const START_EXPIRY_MS = 10 * 60_000;

/**
 * A crew thread Captain asked bb for and has not taken in yet. The row is
 * written before the request, and `settle` in `starts.ts` ends it.
 */
export type CrewStart = {
  /** Also in the thread's `pluginMetadata.crew.start`, which is how a late thread is known. */
  id: string;
  captainId: string;
  taskId: string;
  taskKey: string;
  role: Role;
  rung: number | null;
  baseBranch: string | null;
  startedAt: number;
  /** The newest rule in CREW.md at the request. */
  ruleId: number;
  /** The review round the thread was started for. */
  round: Round | null;
  /** The failed thread a rate-limit fallback replaces with it. */
  restarts: string | null;
  /** bb's answer when it did not give a thread. */
  failure: string | null;
};

type Raw = Omit<CrewStart, "role" | "round"> & { role: string; round: string | null };

// Written by this module alone from a `Round`, so its shape is checked no further.
const roundSchema = z.custom<Round>((value) => typeof value === "object" && value !== null);

const SELECT = `SELECT id, captain_id AS captainId, linear_issue_id AS taskId, linear_issue_key AS taskKey, role,
  rung, base_branch AS baseBranch, started_at AS startedAt, rule_id AS ruleId, round_json AS round, restarts, failure
  FROM crew_starts`;

export function startTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS crew_starts (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    linear_issue_id TEXT NOT NULL,
    linear_issue_key TEXT NOT NULL,
    role TEXT NOT NULL,
    rung INTEGER,
    base_branch TEXT,
    started_at INTEGER NOT NULL,
    rule_id INTEGER NOT NULL,
    round_json TEXT,
    restarts TEXT,
    failure TEXT
  )`);
  const { run, all } = sqlOps(db);
  const read = (where: string, params: string[]): CrewStart[] =>
    all<Raw>(`${SELECT} ${where} ORDER BY started_at, rowid`, params).flatMap((row) => {
      const role = parseRole(row.role);
      return role === null ? [] : [{ ...row, role, round: parseColumn(row.round, roundSchema) }];
    });
  return {
    openStart: (s: Omit<CrewStart, "failure">): void => {
      run(`INSERT INTO crew_starts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`, [
        s.id,
        s.captainId,
        s.taskId,
        s.taskKey,
        s.role,
        s.rung,
        s.baseBranch,
        s.startedAt,
        s.ruleId,
        s.round === null ? null : JSON.stringify(s.round),
        s.restarts,
      ]);
    },
    crewStart: (id: string): CrewStart | null => read("WHERE id = ?", [id])[0] ?? null,
    /** Every start not settled yet, oldest first, of one Captain or of all. */
    crewStarts: (captainId?: string): CrewStart[] =>
      captainId === undefined ? read("", []) : read("WHERE captain_id = ?", [captainId]),
    failStart: (id: string, failure: string): void => {
      run("UPDATE crew_starts SET failure = ? WHERE id = ?", [failure, id]);
    },
    endStart: (id: string): boolean =>
      run("DELETE FROM crew_starts WHERE id = ?", [id]).changes > 0,
  };
}
