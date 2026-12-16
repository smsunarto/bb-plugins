import { idList, IN_IDS, ensureColumns, type Database } from "./migrations.ts";
import { referenceColumns, sqlOps } from "./references.ts";

type Kind = "report" | "routine";
export const OBLIGATION_OVERDUE_MS = 15 * 60_000;
type Pending = {
  kind: Kind;
  id: string;
  since: number;
  label: string;
  retriedAt: number | null;
  confirmedAt: number | null;
};
type Visible = Pending & { key: string; snoozedUntil: number | null; skipOrder: number | null };

function installTracking(db: Database) {
  // Schema and baseline commit together. An interrupted upgrade must never turn old deliveries into obligations.
  db.transaction(() => {
    for (const table of ["crew_reports", "routine_runs"]) {
      const tracked = ensureColumns(db, table, []).has("outcome_state");
      ensureColumns(db, table, [
        "outcome_state TEXT NOT NULL DEFAULT 'pending'",
        "outcome_action TEXT",
        "outcome_detail TEXT",
        "outcome_at INTEGER",
        "retried_at INTEGER",
        "retry_confirmed_at INTEGER",
      ]);
      if (!tracked) {
        const report = table === "crew_reports";
        db.exec(`UPDATE ${table} SET outcome_state='handled', outcome_action='pre-tracking',
 outcome_at=${report ? "coalesce(delivery_updated_at,created_at)" : "at"}
 WHERE ${report ? "delivery_state='delivered'" : "status IN ('sent','queued')"}`);
      }
    }
    ensureColumns(db, "routine_runs", ["wake_text TEXT", "wake_id TEXT"]);
  })();
}
export function outcomes(db: Database, native: boolean) {
  const { run, all, get } = sqlOps(db);
  const { idColumn, keyColumn } = referenceColumns(native);
  installTracking(db);
  db.exec(`CREATE INDEX IF NOT EXISTS report_outcomes ON crew_reports(captain_id) WHERE outcome_state='pending' AND notify=1 AND delivery_state='delivered';
 CREATE UNIQUE INDEX IF NOT EXISTS routine_wake ON routine_runs(wake_id) WHERE wake_id IS NOT NULL;`);
  const reports = `captain_id=? AND notify=1 AND delivery_state='delivered' AND ${idColumn} IS NOT NULL`;
  const runs =
    "routine_id IN (SELECT id FROM routines WHERE captain_id=?) AND status IN ('sent','queued')";
  const pending = "outcome_state='pending'";
  const table = (kind: Kind) => (kind === "report" ? "crew_reports" : "routine_runs");
  const where = (kind: Kind) =>
    kind === "report"
      ? `${reports} AND lookup_token=?`
      : `${runs} AND (wake_id=? OR CAST(id AS TEXT)=? )`;
  const params = (owner: string, kind: Kind, id: string) =>
    kind === "report" ? [owner, id] : [owner, id, id];
  // Obligation keys use stable report tokens and run IDs in both tracker modes.
  const obligations = `WITH pending AS (
 SELECT 'report' kind,lookup_token id,${keyColumn} label,coalesce(delivery_updated_at,created_at) delivered,
 retried_at retriedAt,retry_confirmed_at confirmedAt
 FROM crew_reports WHERE ${reports} AND ${pending} AND wake_text IS NOT NULL
 UNION ALL
 SELECT 'routine',wake_id,routine_id,at,retried_at,retry_confirmed_at
 FROM routine_runs WHERE ${runs} AND ${pending} AND wake_text IS NOT NULL
 ), obligations AS (
 SELECT *,coalesce(confirmedAt,retriedAt,delivered) since,'health:obligation:'||kind||':'||id AS key FROM pending
 )`;
  return {
    pendingObligations(owner: string, before: number) {
      return all<Pending>(obligations + " SELECT * FROM obligations WHERE since<=?", [
        owner,
        owner,
        before,
      ]);
    },
    unsurfacedObligations(owner: string, before: number) {
      return all<{ key: string }>(
        obligations +
          ` SELECT o.key FROM obligations o LEFT JOIN notices n ON n.key=o.key
 WHERE n.sent_at IS NULL AND n.dismissed_at IS NULL AND o.since<=?`,
        [owner, owner, before],
      );
    },
    // A confirmed retry can become visible again with no thread event. Include the
    // count in the existing crew watch signature without loading any wake bodies.
    overdueRetryCount(owner: string, before: number) {
      return get<{ total: number }>(
        obligations +
          ` SELECT count(*) total FROM obligations o JOIN notices n ON n.key=o.key WHERE o.confirmedAt<=? AND n.sent_at IS NOT NULL AND n.dismissed_at IS NULL`,
        [owner, owner, before],
      )!.total;
    },
    surfacedObligations(owner: string, before: number) {
      return all<Visible>(
        obligations +
          ` SELECT o.*,n.snoozed_until snoozedUntil,n.skip_order skipOrder
 FROM obligations o JOIN notices n ON n.key=o.key
 WHERE n.sent_at IS NOT NULL AND n.dismissed_at IS NULL AND (o.confirmedAt IS NULL OR o.confirmedAt<=?)`,
        [owner, owner, before],
      );
    },
    pendingRoutineDeliveries(owner: string, at: number) {
      return all<{ id: number; wakeId: string | null; status: "sent" | "queued" }>(
        `SELECT id,wake_id wakeId,status FROM routine_runs WHERE ${runs} AND ${pending} AND at<=?`,
        [owner, at],
      );
    },
    handleReports(
      owner: string,
      action: string,
      at: number,
      tasks?: readonly string[],
      thread?: string,
      key?: string,
    ) {
      if (!tasks?.length && !key) return 0;
      const target = tasks?.length ? `${idColumn} ${IN_IDS}` : `${keyColumn}=?`;
      return run(
        `UPDATE crew_reports SET outcome_state='handled',outcome_action=?,outcome_at=?
         WHERE ${reports} AND ${pending} AND coalesce(delivery_updated_at,created_at)<=?
         AND ${target} AND (? IS NULL OR thread_id=?)`,
        [
          action,
          at,
          owner,
          at,
          tasks?.length ? idList(tasks) : key?.toUpperCase(),
          thread ?? null,
          thread ?? null,
        ],
      ).changes;
    },
    handleRoutineRuns(owner: string, action: string, at: number, ids: number[]) {
      if (!ids.length) return 0;
      return run(
        `UPDATE routine_runs SET outcome_state='handled',outcome_action=?,outcome_at=?
        WHERE ${runs} AND ${pending} AND id ${IN_IDS}`,
        [action, at, owner, JSON.stringify(ids)],
      ).changes;
    },
    outcomeOwner(kind: Kind, id: string) {
      const row =
        kind === "report"
          ? get<{ owner: string | null }>(
              `SELECT captain_id owner FROM crew_reports WHERE lookup_token=? AND notify=1 AND delivery_state='delivered' AND ${idColumn} IS NOT NULL`,
              [id],
            )
          : get<{ owner: string }>(
              `SELECT r.captain_id owner FROM routine_runs u JOIN routines r ON r.id=u.routine_id WHERE u.status IN ('sent','queued') AND (u.wake_id=? OR CAST(u.id AS TEXT)=?)`,
              [id, id],
            );
      return row?.owner ?? null;
    },
    ackOutcome(owner: string, kind: Kind, id: string, note: string | null, at: number) {
      const filter = where(kind),
        args = params(owner, kind, id);
      if (!get(`SELECT 1 FROM ${table(kind)} WHERE ${filter}`, args)) return null;
      // An explicit result can enrich an automatic action once. Replayed acks keep the original result.
      const eligible =
        kind === "routine" && note?.trim()
          ? `(${pending} OR (outcome_state='handled' AND outcome_detail IS NULL))`
          : pending;
      return run(
        `UPDATE ${table(kind)} SET
 outcome_state=CASE WHEN ${pending} THEN 'acked' ELSE outcome_state END,
 outcome_action=CASE WHEN ${pending} THEN 'ack' ELSE outcome_action END,
 outcome_detail=?,
 outcome_at=CASE WHEN ${pending} THEN ? ELSE outcome_at END
 WHERE ${filter} AND ${eligible}`,
        [note, at, ...args],
      ).changes;
    },
    confirmRetry(owner: string, kind: Kind, id: string, at: number) {
      run(
        `UPDATE ${table(kind)} SET retry_confirmed_at=? WHERE ${where(kind)} AND retried_at IS NOT NULL AND retry_confirmed_at IS NULL`,
        [at, ...params(owner, kind, id)],
      );
    },
    // A lost response must never resend the wake. Retain the claim even if delivery is uncertain.
    claimRetry(owner: string, kind: Kind, id: string, at: number) {
      return get<{ wake: string }>(
        `UPDATE ${table(kind)} SET retried_at=? WHERE ${where(kind)} AND ${pending} AND retried_at IS NULL AND wake_text IS NOT NULL RETURNING wake_text wake`,
        [at, ...params(owner, kind, id)],
      )?.wake;
    },
  };
}
