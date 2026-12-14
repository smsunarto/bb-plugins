import { referenceColumns } from "./references.ts";
import { parseRole, type Role } from "../roles.ts";
import { idList, IN_IDS, type Database } from "./migrations.ts";

export type CrewRole = {
  threadId: string;
  captainId: string;
  role: Role;
  reportDueSince: number | null;
  contractSent: boolean;
  /** The ladder rung it started on; null for threads brought in or started before ladders. */
  rung: number | null;
  /** The base branch dispatch gave it, so a restart starts from the same one. */
  baseBranch: string | null;
  /** When this thread was first confirmed attached to its Tasks task; null while never attached. */
  attachedAt: number | null;
};

/** A crew row as written: rung, base branch, and attached timestamp default to none. */
export type CrewRoleInput = Omit<CrewRole, "rung" | "baseBranch" | "attachedAt"> &
  Partial<Pick<CrewRole, "rung" | "baseBranch" | "attachedAt">>;

/** A rate-limited crew thread's restart, advanced one step per pass until the Captain is woken. */
export type Fallback = {
  failedThreadId: string;
  captainId: string;
  taskId: string;
  taskKey: string;
  role: Role;
  fromRung: number;
  fromLabel: string;
  toRung: number | null;
  toLabel: string | null;
  baseBranch: string | null;
  skipped: string[];
  newThreadId: string | null;
  archived: boolean;
  wokeAt: number | null;
  createdAt: number;
  heldSeq: number | null;
  heldCheckedAt: number | null;
  holdReleased: boolean;
};

/** The fixed instructions a thread's session holds, as `configure` rendered them. */
export type Served = {
  threadId: string;
  captainId: string;
  spec: string;
  text: string;
  fingerprint: string;
  servedAt: number;
};

/** A rule `bb captain tell --rule` added to CREW.md; ids grow in the order rules were added. */
export type CrewRule = { id: number; text: string };

const CREW_ROLE_COLS = `thread_id AS threadId, captain_id AS captainId, role,
  report_due_since AS reportDueSince, contract_sent AS contractSent, rung,
  base_branch AS baseBranch, attached_at AS attachedAt`;
type RawCrewRole = Omit<CrewRole, "role" | "contractSent"> & {
  role: string;
  contractSent: number;
};

type RawFallback = Omit<Fallback, "role" | "skipped" | "archived" | "holdReleased"> & {
  role: string;
  skipped: string;
  archived: number;
  holdReleased: number;
};

const SERVED_COLS = `thread_id AS threadId, captain_id AS captainId, spec, text, fingerprint,
  served_at AS servedAt`;

function toCrewRole(row: RawCrewRole): CrewRole | null {
  const role = parseRole(row.role);
  return role === null ? null : { ...row, role, contractSent: row.contractSent === 1 };
}

function toFallback(row: RawFallback): Fallback | null {
  const role = parseRole(row.role);
  if (role === null) return null;
  return {
    ...row,
    role,
    skipped: JSON.parse(row.skipped) as string[],
    archived: row.archived === 1,
    holdReleased: row.holdReleased === 1,
  };
}

const CREW_ROLE_INSERT = `INSERT INTO crew_roles
  (thread_id, captain_id, role, report_due_since, contract_sent, rung, base_branch, attached_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

const crewRoleParams = (crew: CrewRoleInput) =>
  [
    crew.threadId,
    crew.captainId,
    crew.role,
    crew.reportDueSince,
    crew.contractSent ? 1 : 0,
    crew.rung ?? null,
    crew.baseBranch ?? null,
    crew.attachedAt ?? null,
  ] as const;

function putCrewRoleRow(db: Database, crew: CrewRoleInput): void {
  db.prepare(
    `${CREW_ROLE_INSERT}
     ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
       role = excluded.role, report_due_since = excluded.report_due_since,
       contract_sent = excluded.contract_sent, rung = excluded.rung,
       base_branch = excluded.base_branch,
       attached_at = COALESCE(excluded.attached_at, crew_roles.attached_at)`,
  ).run(...crewRoleParams(crew));
}

function markRulesSeenRow(db: Database, threadId: string, ruleId: number): void {
  if (ruleId <= 0) return;
  db.prepare(
    `INSERT INTO crew_rule_marks (thread_id, rule_id) VALUES (?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET rule_id = MAX(crew_rule_marks.rule_id, excluded.rule_id)`,
  ).run(threadId, ruleId);
}

export function crewTables(db: Database, native = false) {
  const { idColumn, keyColumn } = referenceColumns(native);

  const crewRolesStmt = db.prepare<[string], RawCrewRole>(
    `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE thread_id ${IN_IDS}`,
  );
  const selectCrewRole = db.prepare<[string], RawCrewRole>(
    `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE thread_id = ?`,
  );
  const selectPendingAdoption = db.prepare<
    [string, string],
    { taskId: string | null; taskKey: string }
  >(
    `SELECT ${idColumn} AS taskId, ${keyColumn} AS taskKey FROM pending_adoptions WHERE ${keyColumn} IS NOT NULL AND thread_id = ? AND captain_id = ?`,
  );
  const run = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);
  return {
    crewRole(threadId: string): CrewRole | null {
      const row = selectCrewRole.get(threadId);
      return row === undefined ? null : toCrewRole(row);
    },
    /** A retired role still has a row (null). Only a missing row may inherit a role. */
    crewRolesFor(threadIds: readonly string[]): Map<string, CrewRole | null> {
      const roles = new Map<string, CrewRole | null>();
      if (threadIds.length === 0) return roles;
      for (const row of crewRolesStmt.all(idList(threadIds)))
        roles.set(row.threadId, toCrewRole(row));
      return roles;
    },
    hasCrewRow: (threadId: string): boolean => selectCrewRole.get(threadId) !== undefined,
    pendingAdoption: (threadId: string, captainId: string) =>
      selectPendingAdoption.get(threadId, captainId) ?? null,
    beginAdoption: (
      threadId: string,
      captainId: string,
      task: { id: string; key: string },
    ): void => {
      run(
        `INSERT INTO pending_adoptions (thread_id, captain_id, ${keyColumn}, ${idColumn}) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
           ${keyColumn} = excluded.${keyColumn}, ${idColumn} = excluded.${idColumn} WHERE pending_adoptions.${keyColumn} IS NOT NULL`,
        threadId,
        captainId,
        task.key,
        task.id,
      );
    },
    finishAdoption(threadId: string, crew: CrewRoleInput | null, rulesSeen: number | null): void {
      db.transaction(() => {
        if (crew !== null) putCrewRoleRow(db, crew);
        if (rulesSeen !== null) markRulesSeenRow(db, threadId, rulesSeen);
        run(
          `DELETE FROM pending_adoptions WHERE ${keyColumn} IS NOT NULL AND thread_id = ?`,
          threadId,
        );
      })();
    },
    crewRolesOf: (captainId: string): CrewRole[] =>
      db
        .prepare<[string], RawCrewRole>(
          `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE captain_id = ? ORDER BY rowid`,
        )
        .all(captainId)
        .flatMap((row) => toCrewRole(row) ?? []),
    backfillCrewRole: (crew: CrewRoleInput): boolean =>
      selectPendingAdoption.get(crew.threadId, crew.captainId) === undefined &&
      run(`${CREW_ROLE_INSERT} ON CONFLICT (thread_id) DO NOTHING`, ...crewRoleParams(crew))
        .changes > 0,
    markCrewAttached: (threadId: string, at: number): void => {
      run(
        "UPDATE crew_roles SET attached_at = COALESCE(attached_at, ?) WHERE thread_id = ?",
        at,
        threadId,
      );
    },
    setReportDue: (threadId: string, at: number): void => {
      run("UPDATE crew_roles SET report_due_since = ? WHERE thread_id = ?", at, threadId);
    },
    setContractSent: (threadId: string): void => {
      run("UPDATE crew_roles SET contract_sent = 1 WHERE thread_id = ?", threadId);
    },
    putCrewRole: (crew: CrewRoleInput): void => putCrewRoleRow(db, crew),
    ...instructionTables(db),
    ...fallbackTables(db, native),
  };
}

function instructionTables(db: Database) {
  const run = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);
  return {
    addRule(captainId: string, text: string, at: number): CrewRule {
      run(
        `INSERT INTO crew_rules (captain_id, text, created_at) VALUES (?, ?, ?)
         ON CONFLICT (captain_id, text) DO NOTHING`,
        captainId,
        text,
        at,
      );
      return db
        .prepare<[string, string], CrewRule>(
          "SELECT id, text FROM crew_rules WHERE captain_id = ? AND text = ?",
        )
        .get(captainId, text) as CrewRule;
    },
    latestRuleId: (captainId: string): number =>
      db
        .prepare<[string], { id: number | null }>(
          "SELECT MAX(id) AS id FROM crew_rules WHERE captain_id = ?",
        )
        .get(captainId)?.id ?? 0,
    unseenRules: (captainId: string, threadId: string): CrewRule[] =>
      db
        .prepare<[string, string], CrewRule>(
          `SELECT id, text FROM crew_rules WHERE captain_id = ? AND id > COALESCE(
             (SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?), 0) ORDER BY id`,
        )
        .all(captainId, threadId),
    ruleSeen: (threadId: string, ruleId: number): boolean =>
      (db
        .prepare<[string], { rule_id: number }>(
          "SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?",
        )
        .get(threadId)?.rule_id ?? -1) >= ruleId,
    markRulesSeen: (threadId: string, ruleId: number): void =>
      markRulesSeenRow(db, threadId, ruleId),
    recordServed: (s: Served): void => {
      run(
        `INSERT INTO served_instructions (thread_id, captain_id, spec, text, fingerprint, served_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING`,
        s.threadId,
        s.captainId,
        s.spec,
        s.text,
        s.fingerprint,
        s.servedAt,
      );
    },
    servedOf: (threadIds: readonly string[]): Served[] =>
      threadIds.length === 0
        ? []
        : db
            .prepare<[string], Served>(
              `SELECT ${SERVED_COLS} FROM served_instructions WHERE thread_id ${IN_IDS}`,
            )
            .all(idList(threadIds)),
    swapServed: (
      threadId: string,
      fromFingerprint: string,
      to: Pick<Served, "text" | "fingerprint" | "servedAt">,
    ): boolean =>
      run(
        `UPDATE served_instructions SET text = ?, fingerprint = ?, served_at = ?
         WHERE thread_id = ? AND fingerprint = ?`,
        to.text,
        to.fingerprint,
        to.servedAt,
        threadId,
        fromFingerprint,
      ).changes === 1,
    forgetServed: (threadId: string): boolean =>
      run("DELETE FROM served_instructions WHERE thread_id = ?", threadId).changes > 0,
  };
}

function fallbackTables(db: Database, native: boolean) {
  const { idColumn, keyColumn } = referenceColumns(native);
  const FALLBACK_COLS = `failed_thread_id AS failedThreadId, captain_id AS captainId,
  ${idColumn} AS taskId, ${keyColumn} AS taskKey, role, from_rung AS fromRung, from_label AS fromLabel,
  to_rung AS toRung, to_label AS toLabel, base_branch AS baseBranch, skipped,
  new_thread_id AS newThreadId, archived, woke_at AS wokeAt, created_at AS createdAt,
  held_seq AS heldSeq, held_checked_at AS heldCheckedAt, hold_released AS holdReleased`;
  const releaseHold = db.prepare(
    `UPDATE fallbacks SET hold_released = 1,
       held_seq = CASE WHEN to_rung IS NULL THEN held_seq ELSE NULL END
     WHERE ${idColumn} IS NOT NULL AND failed_thread_id = ? AND held_seq IS NOT NULL AND hold_released = 0`,
  );
  const getFallback = (failedThreadId: string): Fallback | null => {
    const row = db
      .prepare<[string], RawFallback>(
        `SELECT ${FALLBACK_COLS} FROM fallbacks WHERE ${idColumn} IS NOT NULL AND failed_thread_id = ?`,
      )
      .get(failedThreadId);
    return row === undefined ? null : toFallback(row);
  };
  const listFallbacks = (sql: string, param: string): Fallback[] =>
    db
      .prepare<[string], RawFallback>(sql)
      .all(param)
      .flatMap((row) => toFallback(row) ?? []);
  const setFallbackCol = (
    column: "new_thread_id" | "archived" | "woke_at" | "held_checked_at",
    failedThreadId: string,
    value: string | number,
  ) => {
    db.prepare(
      `UPDATE fallbacks SET ${column} = ? WHERE ${idColumn} IS NOT NULL AND failed_thread_id = ?`,
    ).run(value, failedThreadId);
  };
  const agyRow = db.prepare<[string], { seen_updated_at: number; floor_seq: number | null }>(
    "SELECT seen_updated_at, floor_seq FROM agy_idle_judged WHERE thread_id = ?",
  );

  return {
    fallback: getFallback,
    openFallback: (
      f: Omit<Fallback, "newThreadId" | "archived" | "wokeAt" | "heldCheckedAt" | "holdReleased">,
    ): boolean =>
      db
        .prepare(
          `INSERT INTO fallbacks (failed_thread_id, captain_id, ${idColumn}, ${keyColumn}, role,
             from_rung, from_label, to_rung, to_label, base_branch, skipped, created_at, held_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (failed_thread_id) DO NOTHING`,
        )
        .run(
          f.failedThreadId,
          f.captainId,
          f.taskId,
          f.taskKey,
          f.role,
          f.fromRung,
          f.fromLabel,
          f.toRung,
          f.toLabel,
          f.baseBranch,
          JSON.stringify(f.skipped),
          f.createdAt,
          f.heldSeq,
        ).changes > 0,
    heldFallbacks: (threadIds: readonly string[]): Fallback[] =>
      threadIds.length === 0
        ? []
        : listFallbacks(
            `SELECT ${FALLBACK_COLS} FROM fallbacks WHERE ${idColumn} IS NOT NULL AND held_seq IS NOT NULL AND failed_thread_id ${IN_IDS}`,
            idList(threadIds),
          ),
    releaseFallbackHold: (threadId: string): void => {
      releaseHold.run(threadId);
    },
    closeReleasedFallback: (threadId: string): number | null =>
      db
        .prepare<[string], { held_seq: number }>(
          `DELETE FROM fallbacks WHERE ${idColumn} IS NOT NULL AND failed_thread_id = ? AND held_seq IS NOT NULL
             AND hold_released = 1 AND to_rung IS NULL AND woke_at IS NOT NULL
           RETURNING held_seq`,
        )
        .get(threadId)?.held_seq ?? null,
    setFallbackHoldChecked: (threadId: string, updatedAt: number): void =>
      setFallbackCol("held_checked_at", threadId, updatedAt),
    agyJudgedAt: (threadId: string): number | null => agyRow.get(threadId)?.seen_updated_at ?? null,
    agyFloorSeq: (threadId: string): number | null => agyRow.get(threadId)?.floor_seq ?? null,
    setAgyFloorSeq(threadId: string, seq: number): void {
      db.prepare(
        `INSERT INTO agy_idle_judged (thread_id, seen_updated_at, floor_seq) VALUES (?, -1, ?)
         ON CONFLICT (thread_id) DO UPDATE SET seen_updated_at = -1,
           floor_seq = MAX(COALESCE(floor_seq, excluded.floor_seq), excluded.floor_seq)`,
      ).run(threadId, seq);
    },
    setAgyJudgedAt(threadId: string, updatedAt: number): void {
      db.prepare(
        `INSERT INTO agy_idle_judged (thread_id, seen_updated_at) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET seen_updated_at = excluded.seen_updated_at`,
      ).run(threadId, updatedAt);
    },
    openFallbacks: (captainId: string): Fallback[] =>
      listFallbacks(
        `SELECT ${FALLBACK_COLS} FROM fallbacks WHERE ${idColumn} IS NOT NULL AND captain_id = ? AND woke_at IS NULL
         ORDER BY created_at, failed_thread_id`,
        captainId,
      ),
    setFallbackThread: (failedThreadId: string, newThreadId: string): void =>
      setFallbackCol("new_thread_id", failedThreadId, newThreadId),
    closeFallbackBlocked(failedThreadId: string, reason: string): void {
      const existing = getFallback(failedThreadId);
      if (existing === null) return;
      const skipped = existing.skipped.includes(reason)
        ? existing.skipped
        : [...existing.skipped, reason];
      db.prepare(
        `UPDATE fallbacks SET to_rung = NULL, to_label = NULL, skipped = ? WHERE ${idColumn} IS NOT NULL AND failed_thread_id = ?`,
      ).run(JSON.stringify(skipped), failedThreadId);
    },
    setFallbackArchived: (failedThreadId: string): void =>
      setFallbackCol("archived", failedThreadId, 1),
    setFallbackWoke: (failedThreadId: string, at: number): void =>
      setFallbackCol("woke_at", failedThreadId, at),
  };
}
