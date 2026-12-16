import { createHash } from "node:crypto";
import { ensureColumns, type Database } from "./migrations.ts";
import { sqlOps } from "./references.ts";
import type { CrewRow } from "../tasks-client.ts";

export type LegacyEvidence = Pick<CrewRow, "threadId" | "lastNotifyingComment"> & {
  taskId: string;
};
export type Mode = "v1" | "v2";
type State = {
  tasksMode: Mode;
  phase: "initial" | "applying" | "applied" | "reverting" | "reverted";
  rollback_closed_at: number | null;
  warnings: string;
};
export type Target = { kind: "crew" | "title" | "routine" | "file"; id: string; captain: string };
export type Step = Target & { before: string | null; after: string | null };
export const hashImage = (value: string | null) =>
  createHash("sha256")
    .update(value === null ? "missing" : "present:" + value)
    .digest("hex");
type Saved = Step & {
  seq: number;
  state: "pending" | "applied" | "reverted";
  writing: string | null;
  before_hash: string;
  after_hash: string;
};
const NATIVE_REF_TABLES = [
  "task_owners",
  "crew_reports",
  "issue_threads",
  "issue_verdicts",
  "pending_adoptions",
  "fallbacks",
  "asks",
  "notes",
] as const;

export function cutoverTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS cutover_state(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), tasksMode TEXT NOT NULL DEFAULT 'v1',
 freeze_at INTEGER,phase TEXT NOT NULL DEFAULT 'initial',rollback_closed_at INTEGER,warnings TEXT NOT NULL DEFAULT '[]');
 INSERT OR IGNORE INTO cutover_state(singleton) VALUES(1);
 CREATE TABLE IF NOT EXISTS cutover_steps(
 seq INTEGER PRIMARY KEY,kind TEXT,id TEXT,captain TEXT,before TEXT,after TEXT,before_hash TEXT,after_hash TEXT,
 state TEXT DEFAULT 'pending',writing TEXT, UNIQUE(kind,captain,id));
 CREATE TABLE IF NOT EXISTS cutover_recoveries(
 thread_id TEXT,kind TEXT,message TEXT,ack_at INTEGER,after_seq INTEGER NOT NULL DEFAULT -1,PRIMARY KEY(thread_id,kind));`);
  ensureColumns(db, "cutover_state", ["legacy_snapshot TEXT NOT NULL DEFAULT '[]'"]);
  ensureColumns(db, "cutover_recoveries", [
    "after_seq INTEGER NOT NULL DEFAULT -1",
    "prior_queued TEXT NOT NULL DEFAULT '[]'",
  ]);
  const ops = sqlOps(db);
  const { run, get, all } = ops;
  const state = () =>
    get<State>("SELECT tasksMode,phase,rollback_closed_at,warnings FROM cutover_state")!;
  const close = () =>
    run("UPDATE cutover_state SET rollback_closed_at=? WHERE rollback_closed_at IS NULL", [
      Date.now(),
    ]);
  const exists = (sql: string) => Boolean(get(`SELECT 1 FROM ${sql} LIMIT 1`));
  let busy = false;
  return {
    state,
    pendingRecovery: () =>
      get<{ reports: number; answers: number; recoveries: number }>(`SELECT
    (SELECT count(*) FROM crew_reports WHERE delivery_state='pending') reports,
    (SELECT count(*) FROM asks WHERE answer IS NOT NULL AND (answer_delivered_at IS NULL OR id IN (SELECT id FROM held_answer_comments))) answers,
    (SELECT count(*) FROM cutover_recoveries WHERE ack_at IS NULL) recoveries`)!,

    close,
    busy: () => busy,
    async exclusive<T>(fn: () => Promise<T>) {
      if (busy) throw new Error("migration in progress");
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
    requireOpen() {
      if (
        !state().rollback_closed_at &&
        (exists("write_intents") ||
          exists("captain_comments") ||
          NATIVE_REF_TABLES.some((t) =>
            exists(
              `${t} WHERE ${t === "asks" || t === "notes" ? "task_key" : "task_id"} IS NULL AND linear_issue_id IS NOT NULL`,
            ),
          ))
      )
        close();
      if (state().rollback_closed_at !== null)
        throw new Error("rollback window closed; freeze and fix forward only");
    },
    plan: db.transaction((steps: Step[], warnings: string[], apply: () => void) => {
      apply();
      for (const s of steps)
        run(
          "INSERT INTO cutover_steps(kind,id,captain,before,after,before_hash,after_hash) VALUES(?,?,?,?,?,?,?)",
          [s.kind, s.id, s.captain, s.before, s.after, hashImage(s.before), hashImage(s.after)],
        );
      run(
        "UPDATE cutover_state SET phase='applying',freeze_at=(SELECT at FROM captain_maintenance),warnings=?",
        [JSON.stringify(warnings)],
      );
    }),
    steps: () => all<Saved>("SELECT * FROM cutover_steps ORDER BY seq"),
    ...modeTables(ops),
    phase: (phase: State["phase"]) =>
      run("UPDATE cutover_state SET phase=? WHERE phase<>?", [phase, phase]),
    mark: (seq: number, status: Saved["state"], writing: string | null) =>
      run("UPDATE cutover_steps SET state=?,writing=? WHERE seq=?", [status, writing, seq]),
    routines: (id: string) =>
      all<{ id: string; instruction: string }>(
        "SELECT id,instruction FROM routines WHERE captain_id=? ORDER BY seq",
        [id],
      ),
    routine: (id: string) =>
      get<{ instruction: string }>("SELECT instruction FROM routines WHERE id=?", [id])
        ?.instruction ?? null,
    updateRoutine: (id: string, value: string) =>
      run("UPDATE routines SET instruction=? WHERE id=?", [value, id]),
    // The latest skipped schedule represents one catch-up, however many ticks were missed.
    // A successful later run (including a normal scheduled fire) consumes it.
    missedSchedules: (currentFreeze: number | null = null) =>
      all<{ id: string; automationId: string; captainId: string; missedRunId: number }>(
        `
        WITH missed AS (
          SELECT routine_id,MAX(id) AS missedRunId FROM routine_runs
          WHERE trigger='schedule' AND reason='Captain maintenance'
            AND at >= COALESCE((SELECT freeze_at FROM cutover_state),?) GROUP BY routine_id
        )
        SELECT r.id,r.automation_id automationId,r.captain_id captainId,missedRunId
        FROM routines r JOIN missed ON missed.routine_id=r.id
        JOIN captains c ON c.thread_id=r.captain_id
        WHERE c.archived_at IS NULL AND r.automation_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM routine_runs later WHERE later.routine_id=r.id
            AND later.id>missedRunId AND later.status IN ('sent','queued'))
        AND NOT EXISTS (SELECT 1 FROM cutover_recoveries
            WHERE thread_id=r.captain_id AND kind='routine:'||r.id||':'||missedRunId AND ack_at IS NOT NULL)`,
        [currentFreeze],
      ),
    bindings: () =>
      all<{
        captain: string;
        project: string;
        prefix: string;
        linearTeamKey: string | null;
        team: string | null;
        org: string | null;
      }>(
        "SELECT captain_id captain,bb_project_id project,tasks_project_key prefix,linear_team_key linearTeamKey,linear_team_id team,linear_organization_id org FROM captain_repos WHERE tasks_project_key IS NOT NULL",
      ),
    stage: (captain: string, project: string, org: string, team: string, key: string) =>
      run(
        "UPDATE captain_repos SET linear_organization_id=?,linear_team_id=?,linear_team_key=? WHERE captain_id=? AND bb_project_id=? AND linear_team_id IS NULL",
        [org, team, key, captain, project],
      ),
    ...recoveries(ops),
    owned: (captain: string) =>
      all<{ id: string }>(
        "SELECT task_id id FROM task_owners WHERE captain_id=? AND task_id IS NOT NULL AND excluded_archive_locator IS NULL",
        [captain],
      ).map((r) => r.id),
    checks: () => ({
      ships: all<{ id: string; head: string | null; ship_data: string | null }>(
        "SELECT id,head,ship_data FROM asks WHERE kind='ship' AND answer IS NULL",
      ),
      reports: all<{ issue: string; comment: string }>(
        "SELECT linear_issue_id issue,linear_comment_id comment FROM crew_reports WHERE excluded_archive_locator IS NULL",
      ),
      owned: all<{ captain: string; issue: string }>(
        "SELECT captain_id captain,linear_issue_id issue FROM task_owners WHERE excluded_archive_locator IS NULL",
      ),
    }),
    inventory() {
      const rows = (sql: string) => all<Record<string, string | null>>(sql);
      return {
        routines: rows("SELECT captain_id,id,name FROM routines"),
        held_routine_events: rows("SELECT * FROM held_routine_events"),
        held_pauses: rows("SELECT * FROM held_pauses"),
        routine_cleanup: rows("SELECT key,kind FROM routine_cleanup"),
        routine_tests: rows("SELECT * FROM routine_tests"),
        asks: rows("SELECT id,kind,task_key,captain_id FROM asks WHERE answer IS NULL"),
        answers: rows(
          "SELECT id,kind,task_key,captain_id FROM asks WHERE answer IS NOT NULL AND answer_delivered_at IS NULL",
        ),
        held_answer_comments: rows(
          "SELECT id,kind,task_key,captain_id FROM held_answer_comments LEFT JOIN asks USING(id)",
        ),
        pending_adoptions: rows("SELECT thread_id,task_id,task_key FROM pending_adoptions"),
        fallbacks: rows(
          "SELECT failed_thread_id,task_id,task_key FROM fallbacks WHERE woke_at IS NULL OR (held_seq IS NOT NULL AND hold_released=0)",
        ),
        model_moves: rows("SELECT source,successor FROM model_moves"),
        model_deliveries: rows("SELECT source,successor FROM model_deliveries"),
        write_intents: rows("SELECT operation_id FROM write_intents WHERE status='pending'"),
        crew_reports: rows(
          "SELECT thread_id,task_id,task_key FROM crew_reports WHERE delivery_state='pending'",
        ),
        links: rows("SELECT thread_id,task_id,task_key,live_status FROM issue_threads"),
        owners: rows("SELECT task_id,task_key FROM task_owners"),
      };
    },
  };
}

function recoveries({ run, get }: ReturnType<typeof sqlOps>) {
  return {
    // A sent or queued run consumes a missed tick even if the process died before ack.
    ackConsumedSchedules: () =>
      run(
        `UPDATE cutover_recoveries SET ack_at=?
      WHERE ack_at IS NULL AND kind GLOB 'routine:*' AND EXISTS (
        SELECT 1 FROM routines r JOIN routine_runs missed ON missed.routine_id=r.id
        WHERE r.captain_id=cutover_recoveries.thread_id
          AND cutover_recoveries.kind='routine:'||r.id||':'||missed.id
          AND EXISTS (SELECT 1 FROM routine_runs later WHERE later.routine_id=r.id
            AND later.id>missed.id AND later.status IN ('sent','queued'))
      )`,
        [Date.now()],
      ),
    recovery: (id: string, kind: string) =>
      get<{ message: string; ack_at: number | null; after_seq: number; prior_queued: string }>(
        "SELECT message,ack_at,after_seq,prior_queued FROM cutover_recoveries WHERE thread_id=? AND kind=?",
        [id, kind],
      ),
    remember: (
      id: string,
      kind: string,
      message: string,
      afterSeq: number,
      priorQueued: string[],
    ) =>
      run(
        "INSERT INTO cutover_recoveries(thread_id,kind,message,after_seq,prior_queued) VALUES(?,?,?,?,?)",
        [id, kind, message, afterSeq, JSON.stringify(priorQueued)],
      ),
    forget: (id: string, kind: string) =>
      run("DELETE FROM cutover_recoveries WHERE thread_id=? AND kind=? AND ack_at IS NULL", [
        id,
        kind,
      ]),
    ack: (id: string, kind: string) =>
      run("UPDATE cutover_recoveries SET ack_at=? WHERE thread_id=? AND kind=?", [
        Date.now(),
        id,
        kind,
      ]),
  };
}

function modeTables({ run, get }: ReturnType<typeof sqlOps>) {
  return {
    legacySnapshot: (): LegacyEvidence[] =>
      JSON.parse(
        get<{ legacy_snapshot: string }>("SELECT legacy_snapshot FROM cutover_state")!
          .legacy_snapshot,
      ),
    switchFromLegacy: (snapshot: LegacyEvidence[]) =>
      run("UPDATE cutover_state SET tasksMode='v2',legacy_snapshot=?", [JSON.stringify(snapshot)]),
    mode: (mode: Mode) =>
      run("UPDATE cutover_state SET tasksMode=? WHERE tasksMode<>?", [mode, mode]),
  };
}
