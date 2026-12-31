import { activeThread, IN_IDS, idList, sqlOps, type Database } from "./sql.ts";
import { parseRole, type Role } from "../../core/roles.ts";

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
  bbProjectId?: string | null;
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

const CREW_ROLE_COLS = `thread_id AS threadId, ${activeThread("crew_roles")} AS captainId, role,
  report_due_since AS reportDueSince, contract_sent AS contractSent, rung,
  base_branch AS baseBranch, attached_at AS attachedAt`;
type RawCrewRole = Omit<CrewRole, "role" | "contractSent"> & { role: string; contractSent: number };
type RawFallback = Omit<Fallback, "role" | "skipped" | "archived" | "holdReleased"> & {
  role: string;
  skipped: string;
  archived: number;
  holdReleased: number;
};
type Ops = ReturnType<typeof sqlOps>;
const SERVED_COLS = `thread_id AS threadId, ${activeThread("served_instructions")} AS captainId, spec, text, fingerprint, served_at AS servedAt`;

function toCrewRole(row: RawCrewRole): CrewRole | null {
  const role = parseRole(row.role);
  return role === null ? null : { ...row, role, contractSent: row.contractSent === 1 };
}

function toFallback(row: RawFallback): Fallback | null {
  const role = parseRole(row.role);
  return role === null
    ? null
    : {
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

const crewRoleParams = (owner: Ops["owner"], c: CrewRoleInput) => [
  c.threadId,
  owner(c.captainId),
  c.role,
  c.reportDueSince,
  c.contractSent ? 1 : 0,
  c.rung ?? null,
  c.baseBranch ?? null,
  c.attachedAt ?? null,
];

function putCrewRoleRow({ run, owner }: Ops, crew: CrewRoleInput): void {
  run(
    `${CREW_ROLE_INSERT} ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
       role = excluded.role, report_due_since = excluded.report_due_since, contract_sent = excluded.contract_sent,
       rung = excluded.rung, base_branch = excluded.base_branch,
       attached_at = COALESCE(excluded.attached_at, crew_roles.attached_at)`,
    crewRoleParams(owner, crew),
  );
}

function markRulesSeenRow(run: Ops["run"], threadId: string, ruleId: number): void {
  if (ruleId <= 0) return;
  run(
    `INSERT INTO crew_rule_marks (thread_id, rule_id) VALUES (?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET rule_id = MAX(crew_rule_marks.rule_id, excluded.rule_id)`,
    [threadId, ruleId],
  );
}

export function crewTables(db: Database) {
  const ops = sqlOps(db);
  const { run, get, all, owner } = ops;
  const roleSql = `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE thread_id = ?`;
  const adoptionSql = `SELECT linear_issue_id AS taskId, linear_issue_key AS taskKey FROM pending_adoptions WHERE linear_issue_key IS NOT NULL AND thread_id = ? AND captain_id = ?`;

  return {
    obligation(threadId: string) {
      return (
        get<{ seq: number }>("SELECT obligation_seq AS seq FROM crew_roles WHERE thread_id=?", [
          threadId,
        ])?.seq ?? 1
      );
    },
    crewRole(threadId: string): CrewRole | null {
      const row = get<RawCrewRole>(roleSql, [threadId]);
      return row === undefined ? null : toCrewRole(row);
    },
    /** A retired role still has a row (null). Only a missing row may inherit a role. */
    crewRolesFor(threadIds: readonly string[]): Map<string, CrewRole | null> {
      const roles = new Map<string, CrewRole | null>();
      if (threadIds.length === 0) return roles;
      for (const row of all<RawCrewRole>(
        `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE thread_id ${IN_IDS}`,
        [idList(threadIds)],
      ))
        roles.set(row.threadId, toCrewRole(row));
      return roles;
    },
    hasCrewRow: (threadId: string): boolean => get(roleSql, [threadId]) !== undefined,
    pendingAdoption: (threadId: string, captainId: string) =>
      get<{ taskId: string | null; taskKey: string }>(adoptionSql, [threadId, owner(captainId)]) ??
      null,
    beginAdoption: (
      threadId: string,
      captainId: string,
      task: { id: string; key: string },
    ): void => {
      run(
        `INSERT INTO pending_adoptions (thread_id, captain_id, linear_issue_key, linear_issue_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
           linear_issue_key = excluded.linear_issue_key, linear_issue_id = excluded.linear_issue_id WHERE pending_adoptions.linear_issue_key IS NOT NULL`,
        [threadId, owner(captainId), task.key, task.id],
      );
    },
    finishAdoption(threadId: string, crew: CrewRoleInput | null, rulesSeen: number | null): void {
      db.transaction(() => {
        if (crew !== null) putCrewRoleRow(ops, crew);
        if (rulesSeen !== null) markRulesSeenRow(run, threadId, rulesSeen);
        run(`DELETE FROM pending_adoptions WHERE linear_issue_key IS NOT NULL AND thread_id = ?`, [
          threadId,
        ]);
      })();
    },
    crewRolesOf: (captainId: string): CrewRole[] =>
      all<RawCrewRole>(
        `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE captain_id = ? ORDER BY rowid`,
        [owner(captainId)],
      ).flatMap((row) => toCrewRole(row) ?? []),
    backfillCrewRole: (crew: CrewRoleInput): boolean =>
      get(adoptionSql, [crew.threadId, owner(crew.captainId)]) === undefined &&
      run(`${CREW_ROLE_INSERT} ON CONFLICT (thread_id) DO NOTHING`, crewRoleParams(owner, crew))
        .changes > 0,
    markCrewAttached: (threadId: string, at: number): void => {
      run("UPDATE crew_roles SET attached_at = COALESCE(attached_at, ?) WHERE thread_id = ?", [
        at,
        threadId,
      ]);
    },
    setReportDue: (threadId: string, at: number): void => {
      run(
        "UPDATE crew_roles SET obligation_seq=obligation_seq+1, report_due_since = ? WHERE thread_id = ?",
        [at, threadId],
      );
    },
    setContractSent: (threadId: string): void => {
      run("UPDATE crew_roles SET contract_sent = 1 WHERE thread_id = ?", [threadId]);
    },
    putCrewRole: (crew: CrewRoleInput): void => putCrewRoleRow(ops, crew),
    ...instructionTables(ops),
    ...fallbackTables(ops),
  };
}

function instructionTables({ run, get, all, owner }: Ops) {
  return {
    addRule(captainId: string, text: string, at: number): CrewRule {
      const own = owner(captainId);
      run(
        "INSERT INTO crew_rules (captain_id, text, created_at) VALUES (?, ?, ?) ON CONFLICT (captain_id, text) DO NOTHING",
        [own, text, at],
      );
      return get<CrewRule>("SELECT id, text FROM crew_rules WHERE captain_id = ? AND text = ?", [
        own,
        text,
      ])!;
    },
    latestRuleId: (captainId: string): number =>
      get<{ id: number | null }>("SELECT MAX(id) AS id FROM crew_rules WHERE captain_id = ?", [
        owner(captainId),
      ])?.id ?? 0,
    unseenRules: (captainId: string, threadId: string): CrewRule[] =>
      all<CrewRule>(
        `SELECT id, text FROM crew_rules WHERE captain_id = ? AND id > COALESCE(
           (SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?), 0) ORDER BY id`,
        [owner(captainId), threadId],
      ),
    ruleSeen: (threadId: string, ruleId: number): boolean =>
      (get<{ rule_id: number }>("SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?", [
        threadId,
      ])?.rule_id ?? -1) >= ruleId,
    markRulesSeen: (threadId: string, ruleId: number): void =>
      markRulesSeenRow(run, threadId, ruleId),
    recordServed: (s: Served): void => {
      run(
        `INSERT INTO served_instructions (thread_id, captain_id, spec, text, fingerprint, served_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING`,
        [s.threadId, owner(s.captainId), s.spec, s.text, s.fingerprint, s.servedAt],
      );
    },
    servedOf: (threadIds: readonly string[]): Served[] =>
      threadIds.length === 0
        ? []
        : all<Served>(`SELECT ${SERVED_COLS} FROM served_instructions WHERE thread_id ${IN_IDS}`, [
            idList(threadIds),
          ]),
    swapServed: (
      threadId: string,
      fromFingerprint: string,
      to: Pick<Served, "text" | "fingerprint" | "servedAt">,
    ): boolean =>
      run(
        "UPDATE served_instructions SET text = ?, fingerprint = ?, served_at = ? WHERE thread_id = ? AND fingerprint = ?",
        [to.text, to.fingerprint, to.servedAt, threadId, fromFingerprint],
      ).changes === 1,
    forgetServed: (threadId: string): boolean =>
      run("DELETE FROM served_instructions WHERE thread_id = ?", [threadId]).changes > 0,
  };
}

function fallbackTables({ run, get, all, owner }: Ops) {
  const cols = `failed_thread_id AS failedThreadId, ${activeThread("fallbacks")} AS captainId,
    linear_issue_id AS taskId, linear_issue_key AS taskKey, role, from_rung AS fromRung, from_label AS fromLabel,
    to_rung AS toRung, to_label AS toLabel, base_branch AS baseBranch, skipped,
    new_thread_id AS newThreadId, archived, woke_at AS wokeAt, created_at AS createdAt,
    bb_project_id AS bbProjectId,held_seq AS heldSeq, held_checked_at AS heldCheckedAt, hold_released AS holdReleased`;
  const from = `SELECT ${cols} FROM fallbacks WHERE linear_issue_id IS NOT NULL`;
  const whereRow = `WHERE linear_issue_id IS NOT NULL AND failed_thread_id = ?`;
  const getFallback = (failedThreadId: string): Fallback | null => {
    const row = get<RawFallback>(`${from} AND failed_thread_id = ?`, [failedThreadId]);
    return row === undefined ? null : toFallback(row);
  };
  const listFallbacks = (sql: string, param: string | null): Fallback[] =>
    all<RawFallback>(sql, [param]).flatMap((row) => toFallback(row) ?? []);
  const setCol = (
    column: "new_thread_id" | "archived" | "woke_at" | "held_checked_at",
    id: string,
    value: string | number,
  ) => {
    run(`UPDATE fallbacks SET ${column} = ? ${whereRow}`, [value, id]);
  };
  const agy = (threadId: string) =>
    get<{ seen_updated_at: number; floor_seq: number | null }>(
      "SELECT seen_updated_at, floor_seq FROM agy_idle_judged WHERE thread_id = ?",
      [threadId],
    );

  return {
    fallback: getFallback,
    openFallback: (
      f: Omit<Fallback, "newThreadId" | "archived" | "wokeAt" | "heldCheckedAt" | "holdReleased">,
    ): boolean =>
      run(
        `INSERT INTO fallbacks (failed_thread_id, captain_id, linear_issue_id, linear_issue_key, role,
           from_rung, from_label, to_rung, to_label, base_branch, skipped, created_at, held_seq,bb_project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?) ON CONFLICT (failed_thread_id) DO NOTHING`,
        [
          f.failedThreadId,
          owner(f.captainId),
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
          f.bbProjectId ?? null,
        ],
      ).changes > 0,
    heldFallbacks: (threadIds: readonly string[]): Fallback[] =>
      threadIds.length === 0
        ? []
        : listFallbacks(
            `${from} AND held_seq IS NOT NULL AND failed_thread_id ${IN_IDS}`,
            idList(threadIds),
          ),
    releaseFallbackHold: (threadId: string): void => {
      run(
        `UPDATE fallbacks SET hold_released = 1, held_seq = CASE WHEN to_rung IS NULL THEN held_seq ELSE NULL END
         ${whereRow} AND held_seq IS NOT NULL AND hold_released = 0`,
        [threadId],
      );
    },
    closeReleasedFallback: (threadId: string): number | null =>
      get<{ held_seq: number }>(
        `DELETE FROM fallbacks ${whereRow} AND held_seq IS NOT NULL AND hold_released = 1 AND to_rung IS NULL AND woke_at IS NOT NULL RETURNING held_seq`,
        [threadId],
      )?.held_seq ?? null,
    setFallbackHoldChecked: (threadId: string, updatedAt: number): void =>
      setCol("held_checked_at", threadId, updatedAt),
    agyJudgedAt: (threadId: string): number | null => agy(threadId)?.seen_updated_at ?? null,
    agyFloorSeq: (threadId: string): number | null => agy(threadId)?.floor_seq ?? null,
    setAgyFloorSeq(threadId: string, seq: number): void {
      run(
        `INSERT INTO agy_idle_judged (thread_id, seen_updated_at, floor_seq) VALUES (?, -1, ?)
         ON CONFLICT (thread_id) DO UPDATE SET seen_updated_at = -1, floor_seq = MAX(COALESCE(floor_seq, excluded.floor_seq), excluded.floor_seq)`,
        [threadId, seq],
      );
    },
    setAgyJudgedAt(threadId: string, updatedAt: number): void {
      run(
        "INSERT INTO agy_idle_judged (thread_id, seen_updated_at) VALUES (?, ?) ON CONFLICT (thread_id) DO UPDATE SET seen_updated_at = excluded.seen_updated_at",
        [threadId, updatedAt],
      );
    },
    openFallbacks: (captainId: string): Fallback[] =>
      listFallbacks(
        `${from} AND captain_id = ? AND woke_at IS NULL ORDER BY created_at, failed_thread_id`,
        owner(captainId),
      ),
    setFallbackThread: (failedThreadId: string, newThreadId: string): void =>
      setCol("new_thread_id", failedThreadId, newThreadId),
    closeFallbackBlocked(failedThreadId: string, reason: string): void {
      const existing = getFallback(failedThreadId);
      if (existing === null) return;
      const skipped = existing.skipped.includes(reason)
        ? existing.skipped
        : [...existing.skipped, reason];
      run(`UPDATE fallbacks SET to_rung = NULL, to_label = NULL, skipped = ? ${whereRow}`, [
        JSON.stringify(skipped),
        failedThreadId,
      ]);
    },
    /** Forget a fallback that has started nothing. */
    dropFallback: (failedThreadId: string): void =>
      void run(`DELETE FROM fallbacks ${whereRow} AND new_thread_id IS NULL`, [failedThreadId]),
    setFallbackArchived: (failedThreadId: string): void => setCol("archived", failedThreadId, 1),
    setFallbackWoke: (failedThreadId: string, at: number): void =>
      setCol("woke_at", failedThreadId, at),
  };
}
