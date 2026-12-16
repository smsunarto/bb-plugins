import { ensureColumns, type Database } from "./migrations.ts";
import { referenceColumns, sqlOps } from "./references.ts";

type Kind = "report" | "routine";
type Pending = { kind: Kind; id: string; since: number; label: string; retryFailed: number };
export function outcomes(db: Database, native: boolean) {
  const { run, all, get } = sqlOps(db);
  const { idColumn, keyColumn } = referenceColumns(native);
  for (const table of ["crew_reports", "routine_runs"])
    ensureColumns(db, table, [
      "outcome_state TEXT NOT NULL DEFAULT 'pending'",
      "outcome_action TEXT",
      "outcome_detail TEXT",
      "outcome_at INTEGER",
      "retried_at INTEGER",
      "retry_failed INTEGER NOT NULL DEFAULT 0",
    ]);
  ensureColumns(db, "routine_runs", ["wake_text TEXT", "wake_id TEXT"]);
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
  return {
    pendingObligations(owner: string, before: number) {
      return all<Pending>(
        `SELECT 'report' kind,lookup_token id,coalesce(delivery_updated_at,created_at) since,${keyColumn} label,retry_failed retryFailed FROM crew_reports WHERE ${reports} AND ${pending} AND (retried_at IS NULL OR retry_failed=1) AND wake_text IS NOT NULL AND coalesce(delivery_updated_at,created_at)<=?
 UNION ALL SELECT 'routine',wake_id,at,routine_id,retry_failed FROM routine_runs WHERE ${runs} AND ${pending} AND (retried_at IS NULL OR retry_failed=1) AND wake_text IS NOT NULL AND at<=?`,
        [owner, before, owner, before],
      );
    },
    handleOutcome(
      owner: string,
      action: string,
      at: number,
      task?: string,
      thread?: string,
      key?: string,
    ) {
      const reportsChanged =
        task || key
          ? run(
              `UPDATE crew_reports SET outcome_state='handled',outcome_action=?,outcome_at=? WHERE ${reports} AND ${pending} AND ${task ? idColumn : keyColumn}=? AND (? IS NULL OR thread_id=?)`,
              [action, at, owner, task ?? key?.toUpperCase(), thread ?? null, thread ?? null],
            ).changes
          : 0;
      const runsChanged = run(
        `UPDATE routine_runs SET outcome_state='handled',outcome_action=?,outcome_at=? WHERE ${runs} AND ${pending} AND at<=?`,
        [action, at, owner, at],
      ).changes;
      return reportsChanged + runsChanged;
    },
    ackOutcome(owner: string, kind: Kind, id: string, note: string | null, at: number) {
      const filter = where(kind),
        args = params(owner, kind, id);
      if (!get(`SELECT 1 FROM ${table(kind)} WHERE ${filter}`, args)) return false;
      run(
        `UPDATE ${table(kind)} SET outcome_state='acked',outcome_action='ack',outcome_detail=?,outcome_at=? WHERE ${filter} AND ${pending}`,
        [note, at, ...args],
      );
      return true;
    },
    failRetry(owner: string, kind: Kind, id: string) {
      run(
        `UPDATE ${table(kind)} SET retry_failed=1 WHERE ${where(kind)} AND ${pending}`,
        params(owner, kind, id),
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
