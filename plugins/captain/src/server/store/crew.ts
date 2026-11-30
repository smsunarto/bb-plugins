import { parseRole, type Role } from "../roles.ts";
import type { Database } from "./migrations.ts";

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
  /** The rung as it read when the thread failed, such as `claude-code claude-fable-5-2 high`. */
  fromLabel: string;
  /** Null when no rung was left. */
  toRung: number | null;
  toLabel: string | null;
  baseBranch: string | null;
  /** Rungs passed over, each with why. */
  skipped: string[];
  newThreadId: string | null;
  archived: boolean;
  wokeAt: number | null;
  createdAt: number;
  /**
   * For a fallback opened from an idle agy quota turn, that turn's
   * `turn/completed` seq: the thread reads as failed until it runs again.
   * Null for an errored thread, and once the hold is released.
   */
  heldSeq: number | null;
  /** The thread `updatedAt` the last release check read events for. */
  heldCheckedAt: number | null;
  /** The thread ran again: it no longer reads as failed, and the row waits to close. */
  holdReleased: boolean;
};

/** The fixed instructions a thread's session holds, as `configure` rendered them. */
export type Served = {
  threadId: string;
  captainId: string;
  /** The rendering inputs, JSON; `instructions.ts` owns the shape. */
  spec: string;
  text: string;
  fingerprint: string;
  servedAt: number;
};

/** A rule `bb captain tell --rule` added to CREW.md; ids grow in the order rules were added. */
export type CrewRule = { id: number; text: string };

export type CrewRoleRecord = {
  thread_id: string;
  captain_id: string;
  role: string;
  report_due_since: number | null;
  contract_sent: number;
  rung: number | null;
  base_branch: string | null;
  attached_at: number | null;
};
type FallbackRecord = {
  failed_thread_id: string;
  captain_id: string;
  task_id: string;
  task_key: string;
  role: string;
  from_rung: number;
  from_label: string;
  to_rung: number | null;
  to_label: string | null;
  base_branch: string | null;
  skipped: string;
  new_thread_id: string | null;
  archived: number;
  woke_at: number | null;
  created_at: number;
  held_seq: number | null;
  held_checked_at: number | null;
  hold_released: number;
};

export function toCrewRole(row: CrewRoleRecord): CrewRole | null {
  const role = parseRole(row.role);
  if (role === null) return null;
  return {
    threadId: row.thread_id,
    captainId: row.captain_id,
    role,
    reportDueSince: row.report_due_since,
    contractSent: row.contract_sent === 1,
    rung: row.rung,
    baseBranch: row.base_branch,
    attachedAt: row.attached_at,
  };
}

function toFallback(row: FallbackRecord): Fallback | null {
  const role = parseRole(row.role);
  if (role === null) return null;
  return {
    failedThreadId: row.failed_thread_id,
    captainId: row.captain_id,
    taskId: row.task_id,
    taskKey: row.task_key,
    role,
    fromRung: row.from_rung,
    fromLabel: row.from_label,
    toRung: row.to_rung,
    toLabel: row.to_label,
    baseBranch: row.base_branch,
    skipped: JSON.parse(row.skipped) as string[],
    newThreadId: row.new_thread_id,
    archived: row.archived === 1,
    wokeAt: row.woke_at,
    createdAt: row.created_at,
    heldSeq: row.held_seq,
    heldCheckedAt: row.held_checked_at,
    holdReleased: row.hold_released === 1,
  };
}

function putCrewRoleRow(db: Database, crew: CrewRoleInput): void {
  db.prepare(
    `INSERT INTO crew_roles
       (thread_id, captain_id, role, report_due_since, contract_sent, rung, base_branch, attached_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
       role = excluded.role, report_due_since = excluded.report_due_since,
       contract_sent = excluded.contract_sent, rung = excluded.rung,
       base_branch = excluded.base_branch,
       attached_at = COALESCE(excluded.attached_at, crew_roles.attached_at)`,
  ).run(
    crew.threadId,
    crew.captainId,
    crew.role,
    crew.reportDueSince,
    crew.contractSent ? 1 : 0,
    crew.rung ?? null,
    crew.baseBranch ?? null,
    crew.attachedAt ?? null,
  );
}

function markRulesSeenRow(db: Database, threadId: string, ruleId: number): void {
  if (ruleId <= 0) return;
  db.prepare(
    `INSERT INTO crew_rule_marks (thread_id, rule_id) VALUES (?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET rule_id = MAX(crew_rule_marks.rule_id, excluded.rule_id)`,
  ).run(threadId, ruleId);
}

export function crewTables(db: Database) {
  const selectCrewRole = db.prepare<[string], CrewRoleRecord>(
    "SELECT * FROM crew_roles WHERE thread_id = ?",
  );
  const selectPendingAdoption = db.prepare<
    [string, string],
    { taskId: string | null; taskKey: string }
  >(
    "SELECT task_id AS taskId, task_key AS taskKey FROM pending_adoptions WHERE thread_id = ? AND captain_id = ?",
  );

  return {
    /** A synchronous read: `configure` calls it while bb builds a session. */
    crewRole(threadId: string): CrewRole | null {
      const row = selectCrewRole.get(threadId);
      return row === undefined ? null : toCrewRole(row);
    },
    /** Whether the thread has a crew row, even one whose role no longer parses (a retired role). */
    hasCrewRow(threadId: string): boolean {
      return selectCrewRole.get(threadId) !== undefined;
    },
    /** The task an interrupted adoption was attaching under this Captain. */
    pendingAdoption(threadId: string, captainId: string) {
      return selectPendingAdoption.get(threadId, captainId) ?? null;
    },
    beginAdoption(threadId: string, captainId: string, task: { id: string; key: string }): void {
      db.prepare(
        `INSERT INTO pending_adoptions (thread_id, captain_id, task_key, task_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
           task_key = excluded.task_key, task_id = excluded.task_id`,
      ).run(threadId, captainId, task.key, task.id);
    },
    finishAdoption(threadId: string, crew: CrewRoleInput | null, rulesSeen: number | null): void {
      db.transaction(() => {
        if (crew !== null) putCrewRoleRow(db, crew);
        if (rulesSeen !== null) markRulesSeenRow(db, threadId, rulesSeen);
        db.prepare("DELETE FROM pending_adoptions WHERE thread_id = ?").run(threadId);
      })();
    },
    /** Every crew row this Captain ever recorded, archived crew included. */
    crewRolesOf(captainId: string): CrewRole[] {
      return db
        .prepare<[string], CrewRoleRecord>(
          "SELECT * FROM crew_roles WHERE captain_id = ? ORDER BY rowid",
        )
        .all(captainId)
        .flatMap((row) => toCrewRole(row) ?? []);
    },
    /** Every crew thread id this Captain ever recorded, rows whose role no longer parses included. */
    crewThreadIdsOf(captainId: string): string[] {
      return db
        .prepare<[string], { thread_id: string }>(
          "SELECT thread_id FROM crew_roles WHERE captain_id = ? ORDER BY rowid",
        )
        .all(captainId)
        .map((row) => row.thread_id);
    },
    /**
     * Write a row only when the thread has none, as a backfill does. A pending
     * adoption owns role setup until it finishes, even before its task is
     * attached: then nothing is written and this returns false.
     */
    backfillCrewRole(crew: CrewRoleInput): boolean {
      if (selectPendingAdoption.get(crew.threadId, crew.captainId) !== undefined) return false;
      const changed = db
        .prepare(
          `INSERT INTO crew_roles
             (thread_id, captain_id, role, report_due_since, contract_sent, rung, base_branch, attached_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING`,
        )
        .run(
          crew.threadId,
          crew.captainId,
          crew.role,
          crew.reportDueSince,
          crew.contractSent ? 1 : 0,
          crew.rung ?? null,
          crew.baseBranch ?? null,
          crew.attachedAt ?? null,
        ).changes;
      return changed > 0;
    },
    /** Record the thread's first confirmed Tasks attach; later calls leave the original timestamp. */
    markCrewAttached(threadId: string, at: number): void {
      db.prepare(
        "UPDATE crew_roles SET attached_at = COALESCE(attached_at, ?) WHERE thread_id = ?",
      ).run(at, threadId);
    },
    /** Move the report-due mark forward; a notifying comment is compared with it, never clears it. */
    setReportDue(threadId: string, at: number): void {
      db.prepare("UPDATE crew_roles SET report_due_since = ? WHERE thread_id = ?").run(
        at,
        threadId,
      );
    },
    setContractSent(threadId: string): void {
      db.prepare("UPDATE crew_roles SET contract_sent = 1 WHERE thread_id = ?").run(threadId);
    },
    putCrewRole(crew: CrewRoleInput): void {
      putCrewRoleRow(db, crew);
    },
  };
}

export function crewRulesTables(db: Database) {
  return {
    /** Record a crew rule once: a rerun with the same text returns the first. */
    addRule(captainId: string, text: string, at: number): CrewRule {
      db.prepare(
        `INSERT INTO crew_rules (captain_id, text, created_at) VALUES (?, ?, ?)
         ON CONFLICT (captain_id, text) DO NOTHING`,
      ).run(captainId, text, at);
      return db
        .prepare<[string, string], CrewRule>(
          "SELECT id, text FROM crew_rules WHERE captain_id = ? AND text = ?",
        )
        .get(captainId, text) as CrewRule;
    },
    /** The newest rule's id, or 0 before the first. */
    latestRuleId(captainId: string): number {
      return (
        db
          .prepare<[string], { id: number | null }>(
            "SELECT MAX(id) AS id FROM crew_rules WHERE captain_id = ?",
          )
          .get(captainId)?.id ?? 0
      );
    },
    /** The Captain's rules this thread has not received, oldest first. */
    unseenRules(captainId: string, threadId: string): CrewRule[] {
      return db
        .prepare<[string, string], CrewRule>(
          `SELECT id, text FROM crew_rules WHERE captain_id = ? AND id > COALESCE(
             (SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?), 0) ORDER BY id`,
        )
        .all(captainId, threadId);
    },
    /** Whether the thread has received this rule. */
    ruleSeen(threadId: string, ruleId: number): boolean {
      const row = db
        .prepare<[string], { rule_id: number }>(
          "SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?",
        )
        .get(threadId);
      return row !== undefined && row.rule_id >= ruleId;
    },
    /** Move the thread's mark up to `ruleId`; never back, so a late write loses nothing. */
    markRulesSeen(threadId: string, ruleId: number): void {
      markRulesSeenRow(db, threadId, ruleId);
    },
  };
}

export function fallbacksAndServedTables(db: Database) {
  function getFallback(failedThreadId: string): Fallback | null {
    const row = db
      .prepare<[string], FallbackRecord>("SELECT * FROM fallbacks WHERE failed_thread_id = ?")
      .get(failedThreadId);
    return row === undefined ? null : toFallback(row);
  }

  return {
    /** Record a thread's first served instructions; a later call keeps the first. */
    recordServed(served: Served): void {
      db.prepare(
        `INSERT INTO served_instructions
           (thread_id, captain_id, spec, text, fingerprint, served_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING`,
      ).run(
        served.threadId,
        served.captainId,
        served.spec,
        served.text,
        served.fingerprint,
        served.servedAt,
      );
    },
    /** The served instructions of these threads; threads with none are left out. */
    servedOf(threadIds: readonly string[]): Served[] {
      if (threadIds.length === 0) return [];
      return db
        .prepare<
          string[],
          {
            thread_id: string;
            captain_id: string;
            spec: string;
            text: string;
            fingerprint: string;
            served_at: number;
          }
        >(
          `SELECT * FROM served_instructions WHERE thread_id IN (${threadIds.map(() => "?").join(", ")})`,
        )
        .all(...threadIds)
        .map((row) => ({
          threadId: row.thread_id,
          captainId: row.captain_id,
          spec: row.spec,
          text: row.text,
          fingerprint: row.fingerprint,
          servedAt: row.served_at,
        }));
    },
    /**
     * Move a thread's served text from `fromFingerprint` to `to`: true for the
     * one caller whose fingerprint still matched, so two passes never send the
     * same change twice. A failed send swaps back.
     */
    swapServed(
      threadId: string,
      fromFingerprint: string,
      to: Pick<Served, "text" | "fingerprint" | "servedAt">,
    ): boolean {
      return (
        db
          .prepare(
            `UPDATE served_instructions SET text = ?, fingerprint = ?, served_at = ?
             WHERE thread_id = ? AND fingerprint = ?`,
          )
          .run(to.text, to.fingerprint, to.servedAt, threadId, fromFingerprint).changes === 1
      );
    },
    /** Drop a thread's served record, for a thread bb no longer has: true when there was one. */
    forgetServed(threadId: string): boolean {
      return (
        db.prepare("DELETE FROM served_instructions WHERE thread_id = ?").run(threadId).changes > 0
      );
    },
    fallback: getFallback,
    /** Record a fallback once; false when the failed thread already has one. */
    openFallback(
      fallback: Omit<
        Fallback,
        "newThreadId" | "archived" | "wokeAt" | "heldCheckedAt" | "holdReleased"
      >,
    ): boolean {
      const result = db
        .prepare(
          `INSERT INTO fallbacks (failed_thread_id, captain_id, task_id, task_key, role,
             from_rung, from_label, to_rung, to_label, base_branch, skipped, created_at, held_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (failed_thread_id) DO NOTHING`,
        )
        .run(
          fallback.failedThreadId,
          fallback.captainId,
          fallback.taskId,
          fallback.taskKey,
          fallback.role,
          fallback.fromRung,
          fallback.fromLabel,
          fallback.toRung,
          fallback.toLabel,
          fallback.baseBranch,
          JSON.stringify(fallback.skipped),
          fallback.createdAt,
          fallback.heldSeq,
        );
      return result.changes > 0;
    },
    /** Fallbacks among these threads that hold their thread, or were released and wait to close. */
    heldFallbacks(threadIds: readonly string[]): Fallback[] {
      if (threadIds.length === 0) return [];
      return db
        .prepare<string[], FallbackRecord>(
          `SELECT * FROM fallbacks WHERE held_seq IS NOT NULL
             AND failed_thread_id IN (${threadIds.map(() => "?").join(", ")})`,
        )
        .all(...threadIds)
        .flatMap((row) => toFallback(row) ?? []);
    },
    /**
     * The thread ran again: it no longer reads as failed. A restart's row
     * drops its hold; a blocked row keeps `held_seq` until it can close.
     */
    releaseFallbackHold(threadId: string): void {
      db.prepare(
        `UPDATE fallbacks SET hold_released = 1,
           held_seq = CASE WHEN to_rung IS NULL THEN held_seq ELSE NULL END
         WHERE failed_thread_id = ? AND held_seq IS NOT NULL AND hold_released = 0`,
      ).run(threadId);
    },
    /**
     * Close a released blocked fallback whose wake was sent, so a later quota
     * turn is judged afresh: the closed `held_seq`, or null when it stays.
     */
    closeReleasedFallback(threadId: string): number | null {
      const row = db
        .prepare<[string], { held_seq: number }>(
          `DELETE FROM fallbacks WHERE failed_thread_id = ? AND held_seq IS NOT NULL
             AND hold_released = 1 AND to_rung IS NULL AND woke_at IS NOT NULL
           RETURNING held_seq`,
        )
        .get(threadId);
      return row?.held_seq ?? null;
    },
    setFallbackHoldChecked(threadId: string, updatedAt: number): void {
      db.prepare("UPDATE fallbacks SET held_checked_at = ? WHERE failed_thread_id = ?").run(
        updatedAt,
        threadId,
      );
    },
    /** The `updatedAt` an idle agy crew thread was last judged not a quota turn at. */
    agyJudgedAt(threadId: string): number | null {
      return (
        db
          .prepare<[string], { seen_updated_at: number }>(
            "SELECT seen_updated_at FROM agy_idle_judged WHERE thread_id = ?",
          )
          .get(threadId)?.seen_updated_at ?? null
      );
    },
    /** The highest turn seq a closed fallback answered: turns at or below it are never judged again. */
    agyFloorSeq(threadId: string): number | null {
      return (
        db
          .prepare<[string], { floor_seq: number | null }>(
            "SELECT floor_seq FROM agy_idle_judged WHERE thread_id = ?",
          )
          .get(threadId)?.floor_seq ?? null
      );
    },
    /** Raise the floor after a close, and let the next pass judge the thread again. */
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
    /** A Captain's fallbacks whose wake has not been sent, oldest first. */
    openFallbacks(captainId: string): Fallback[] {
      return db
        .prepare<[string], FallbackRecord>(
          `SELECT * FROM fallbacks WHERE captain_id = ? AND woke_at IS NULL
           ORDER BY created_at, failed_thread_id`,
        )
        .all(captainId)
        .flatMap((row) => toFallback(row) ?? []);
    },
    setFallbackThread(failedThreadId: string, newThreadId: string): void {
      db.prepare("UPDATE fallbacks SET new_thread_id = ? WHERE failed_thread_id = ?").run(
        newThreadId,
        failedThreadId,
      );
    },
    /** Close an open fallback as blocked (e.g. its task was deleted), waking the Captain once. */
    closeFallbackBlocked(failedThreadId: string, reason: string): void {
      const existing = getFallback(failedThreadId);
      if (existing === null) return;
      const skipped = existing.skipped.includes(reason)
        ? existing.skipped
        : [...existing.skipped, reason];
      db.prepare(
        "UPDATE fallbacks SET to_rung = NULL, to_label = NULL, skipped = ? WHERE failed_thread_id = ?",
      ).run(JSON.stringify(skipped), failedThreadId);
    },
    setFallbackArchived(failedThreadId: string): void {
      db.prepare("UPDATE fallbacks SET archived = 1 WHERE failed_thread_id = ?").run(
        failedThreadId,
      );
    },
    setFallbackWoke(failedThreadId: string, at: number): void {
      db.prepare("UPDATE fallbacks SET woke_at = ? WHERE failed_thread_id = ?").run(
        at,
        failedThreadId,
      );
    },
  };
}
