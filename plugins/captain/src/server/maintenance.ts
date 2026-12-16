import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import { userInfo } from "node:os";
import { cliCommand } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import {
  CAPTAINS_TAG,
  recoveryScope,
  type RecoveryAnswer,
  type RecoveryDecision,
  type MaintenanceStatus,
} from "../contract/rpc.ts";
import { JSON_OPTION, type CommandDeps } from "./commands/deps.ts";
import { guard, refuseWith } from "./output.ts";
import type { Database } from "./store/migrations.ts";
import { sqlOps } from "./store/references.ts";

export type Policy = "allow" | "freeze" | "record";
export const maintenanceMessage = "Captain is in maintenance, retry after it ends";

export function maintenanceTables(db: Database) {
  const { run, get, all } = sqlOps(db);
  // The trigger queues the comment in the same transaction as the answer.
  // The existing answer queue owns its wake, including dismissals without comments.
  const trigger = get<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='hold_answer_comment'",
  );
  if (trigger?.sql.includes("NEW.linear_issue_id") === false)
    db.exec("DROP TRIGGER hold_answer_comment");
  db.exec(`CREATE TABLE IF NOT EXISTS captain_maintenance (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, actor TEXT, at INTEGER, reason TEXT);
 INSERT OR IGNORE INTO captain_maintenance(singleton,enabled) VALUES(1,0);
 CREATE TABLE IF NOT EXISTS maintenance_decisions(
 id TEXT PRIMARY KEY, incident TEXT NOT NULL, action TEXT NOT NULL, head TEXT NOT NULL,
 expiresAt INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
 CREATE TABLE IF NOT EXISTS maintenance_decision_audit(
 id TEXT NOT NULL REFERENCES maintenance_decisions(id), event TEXT NOT NULL,
 actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(id,event));
 CREATE INDEX IF NOT EXISTS maintenance_open ON maintenance_decisions(expiresAt) WHERE state='open';
 DROP TRIGGER IF EXISTS retire_maintenance_decisions;
 CREATE TRIGGER retire_maintenance_decisions AFTER UPDATE ON captain_maintenance
 WHEN OLD.enabled=1 AND NEW.enabled=0
 BEGIN
 INSERT INTO maintenance_decision_audit SELECT id,'cancelled',NEW.actor,NEW.at FROM maintenance_decisions WHERE state='open';
 UPDATE maintenance_decisions SET state='cancelled' WHERE state='open';
 END;
 CREATE TABLE IF NOT EXISTS held_routine_events (id TEXT PRIMARY KEY, action TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS held_pauses (
 captain_id TEXT NOT NULL, routine_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(captain_id,routine_id));
 CREATE TRIGGER IF NOT EXISTS queue_routine_pauses AFTER INSERT ON held_routine_events
 BEGIN
 DELETE FROM held_pauses WHERE captain_id=NEW.id;
 INSERT INTO held_pauses(captain_id,routine_id)
 SELECT captain_id,id FROM routines WHERE captain_id=NEW.id AND NEW.action='pause';
 END;
 CREATE TRIGGER IF NOT EXISTS clear_routine_pauses AFTER DELETE ON held_routine_events
 BEGIN DELETE FROM held_pauses WHERE captain_id=OLD.id; END;
 INSERT OR IGNORE INTO held_pauses(captain_id,routine_id)
 SELECT r.captain_id,r.id FROM routines r JOIN held_routine_events e ON r.captain_id=e.id
 WHERE e.action='pause' AND NOT EXISTS(SELECT 1 FROM held_pauses p WHERE p.captain_id=e.id);
 CREATE TABLE IF NOT EXISTS held_answer_comments (id TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS held_comment_failures (id TEXT PRIMARY KEY REFERENCES held_answer_comments(id) ON DELETE CASCADE, attempts INTEGER NOT NULL);
 CREATE TRIGGER IF NOT EXISTS hold_answer_comment AFTER UPDATE OF answer ON asks
 WHEN OLD.answer IS NULL AND NEW.answer IS NOT NULL AND NEW.dismissed_at IS NULL
 AND (NEW.task_key IS NOT NULL OR NEW.linear_issue_id IS NOT NULL) AND (SELECT enabled FROM captain_maintenance)=1
 BEGIN INSERT OR IGNORE INTO held_answer_comments VALUES(NEW.id); END;`);
  const maintenance = () => {
    const row = get<{
      enabled: number;
      actor: string | null;
      at: number | null;
      reason: string | null;
    }>("SELECT enabled,actor,at,reason FROM captain_maintenance");
    if (!row) throw new Error("Missing maintenance state");
    return { ...row, enabled: Boolean(row.enabled) };
  };
  const archiving = new Set<string>();
  function requireNotArchiving(id: string) {
    if (archiving.has(id)) refuseWith("Captain is archiving", "wait for archive to finish");
  }
  let active = 0;
  return {
    maintenance,
    ...decisionStore(db, maintenance),
    guardedCount: () => active,
    requireNotArchiving,
    async withArchive<T>(id: string, work: () => Promise<T>) {
      requireNotArchiving(id);
      const pending = get<{ id: string }>(
        `SELECT id FROM asks WHERE captain_id=? AND answer IS NOT NULL
      AND (answer_delivered_at IS NULL OR id IN (SELECT id FROM held_answer_comments)) LIMIT 1`,
        [id],
      );
      if (pending)
        refuseWith(
          `Pending answer or task comment for ${pending.id}`,
          `check bb captain status for delivery and recovery options for ${pending.id}`,
        );
      archiving.add(id);
      try {
        return await work();
      } finally {
        archiving.delete(id);
      }
    },
    holdRoutineEvent: (id: string, action: "pause" | "remove") =>
      run(
        action === "pause"
          ? "INSERT OR IGNORE INTO held_routine_events VALUES(?,?)"
          : "INSERT OR REPLACE INTO held_routine_events VALUES(?,?)",
        [id, action],
      ),
    duePauses: (id: string, at: number) =>
      all<{ routineId: string; attempts: number }>(
        "SELECT routine_id AS routineId,attempts FROM held_pauses WHERE captain_id=? AND retry_at<=?",
        [id, at],
      ),
    retryPause: (id: string, routineId: string, at: number) =>
      run(
        "UPDATE held_pauses SET attempts=attempts+1,retry_at=? WHERE captain_id=? AND routine_id=?",
        [at, id, routineId],
      ),
    finishPause: (id: string, routineId: string) =>
      run("DELETE FROM held_pauses WHERE captain_id=? AND routine_id=?", [id, routineId]),
    hasPauses: (id: string) =>
      Boolean(get("SELECT 1 FROM held_pauses WHERE captain_id=? LIMIT 1", [id])),
    routineEvents: () =>
      all<{ id: string; action: "pause" | "remove" }>("SELECT id,action FROM held_routine_events"),
    clearRoutineEvent: (id: string, action: "pause" | "remove") =>
      run("DELETE FROM held_routine_events WHERE id=? AND action=?", [id, action]),
    holdsComment: (id: string) =>
      Boolean(get("SELECT 1 FROM held_answer_comments WHERE id=?", [id])),
    heldComments: () =>
      all<{ id: string; attempts: number }>(
        "SELECT id, COALESCE(attempts,0) attempts FROM held_answer_comments LEFT JOIN held_comment_failures USING(id)",
      ),
    failComment: (id: string) =>
      run(
        "INSERT INTO held_comment_failures VALUES(?,1) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1",
        [id],
      ),
    retryComment: (id: string) =>
      run("DELETE FROM held_comment_failures WHERE id=?", [id]).changes > 0,
    holdComment: (id: string) => run("INSERT OR IGNORE INTO held_answer_comments VALUES(?)", [id]),
    finishComment: (id: string) => run("DELETE FROM held_answer_comments WHERE id=?", [id]),
    setMaintenance(enabled: boolean, actor: string, at: number, reason: string | null) {
      if (enabled && maintenance().enabled) return;
      if (enabled && active)
        refuseWith("Captain work is in flight", "retry maintenance on after it settles");
      run("UPDATE captain_maintenance SET enabled=?, actor=?, at=?, reason=?", [
        Number(enabled),
        actor,
        at,
        reason,
      ]);
    },
    // Take the lease before yielding. A successful freeze never races an admitted write.
    async guarded<T>(policy: Policy, work: () => T | Promise<T>): Promise<T> {
      if (policy === "allow") return work();
      if (policy === "freeze" && maintenance().enabled)
        refuseWith(maintenanceMessage, "retry after maintenance ends");
      active++;
      try {
        return await work();
      } finally {
        active--;
      }
    },
  };
}

function decisionStore(db: Database, maintenance: () => { enabled: boolean }) {
  const { run, get, all } = sqlOps(db);
  return {
    decisions: (now: number, recentOnly = false) =>
      all<RecoveryDecision>(
        `SELECT id,incident,action,head,expiresAt,
 CASE WHEN state='open' AND expiresAt<=? THEN 'expired' ELSE state END AS state
 FROM maintenance_decisions
 ${
   recentOnly
     ? `WHERE rowid IN (
   SELECT rowid FROM maintenance_decisions WHERE state='open' AND expiresAt>?
   UNION SELECT rowid FROM (SELECT rowid FROM maintenance_decisions ORDER BY rowid DESC LIMIT 10)
 )`
     : ""
 }
 ORDER BY rowid DESC`,
        recentOnly ? [now, now] : [now],
      ),
    recordDecision(
      input: Omit<RecoveryAnswer, "answer"> & { answer: "open" | RecoveryAnswer["answer"] },
      actor: string,
      now: number,
    ) {
      const { id, incident, action, head, expiresAt, answer } = input;
      db.transaction(() => {
        if (!maintenance().enabled) refuseWith("Maintenance is off", "check maintenance status");
        if (expiresAt <= now) refuseWith("Decision expired", "open a fresh decision");
        if (expiresAt - now > 86400000)
          refuseWith("Expiry exceeds 24 hours", "use a shorter decision window");
        if (
          action === "rollback" &&
          answer !== "rejected" &&
          get("SELECT 1 FROM cutover_state WHERE rollback_closed_at IS NOT NULL")
        )
          refuseWith("Rollback window closed", "follow the recovery runbook");
        if (answer === "open")
          run(
            "INSERT INTO maintenance_decisions(id,incident,action,head,expiresAt) VALUES(?,?,?,?,?)",
            [id, incident, action, head, expiresAt],
          );
        else if (
          !run(
            "UPDATE maintenance_decisions SET state=? WHERE id=? AND incident=? AND action=? AND head=? AND expiresAt=? AND state='open'",
            [answer, id, incident, action, head, expiresAt],
          ).changes
        )
          refuseWith(
            "Decision already answered, cancelled or scope mismatch",
            "check maintenance status",
          );
        run("INSERT INTO maintenance_decision_audit VALUES(?,?,?,?)", [id, answer, actor, now]);
      })();
    },
  };
}

export function maintenanceStatus({ store, now, tasksMode }: CommandDeps): MaintenanceStatus {
  const freeze = store.maintenance();
  const c = store.cutover;
  const state = c.state();
  const pending = {
    ...c.pendingRecovery(),
    missedSchedules: c.missedSchedules(freeze.enabled ? freeze.at : null).length,
  };
  const rollback = state.rollback_closed_at === null ? "local-unclosed" : "closed";
  const phase = c.busy()
    ? "busy"
    : incomplete(state, tasksMode)
      ? "incomplete"
      : freeze.enabled
        ? "frozen"
        : "idle";
  return {
    ...freeze,
    pending,
    rollback,
    stage: `${phase} · ${state.phase} (${state.tasksMode}) · ${pending.reports} reports, ${pending.answers} answers, ${pending.recoveries} recoveries, ${pending.missedSchedules} missed schedules pending`,
    warning:
      rollback === "closed"
        ? "Rollback window closed."
        : "Local state cannot prove external Linear or wrapper rollback safety.",
    blocked: freeze.enabled
      ? "Task mutations, review, ship, dispatch, ask, tell, verdict, report, milestone and frozen RPCs"
      : "None",
    operator:
      "Operators can act via CLI or banner without a wake. Captains can use bb captain post --kind blocker. Recovery decisions never authorize review or ship.",
    decisions: store.decisions(now(), true),
  };
}
function incomplete(
  state: ReturnType<CommandDeps["store"]["cutover"]["state"]>,
  mode: CommandDeps["tasksMode"],
) {
  return (
    ["applying", "reverting"].includes(state.phase) ||
    (state.phase === "applied" && state.tasksMode === "v1") ||
    (state.phase !== "initial" && state.tasksMode !== mode)
  );
}
export function recordRecovery(
  deps: CommandDeps,
  input: RecoveryAnswer | (Omit<RecoveryAnswer, "answer"> & { answer: "open" }),
  actor: string,
) {
  deps.store.recordDecision(input, actor, deps.now());
  deps.bb.rpc.experimental_invalidate([CAPTAINS_TAG]);
  return { ok: true };
}
function decisionLine(d: RecoveryDecision) {
  return [
    d.id,
    d.state,
    d.incident,
    d.action,
    d.head,
    d.expiresAt,
    new Date(d.expiresAt).toISOString(),
  ].join("  ");
}
export function decisionCommand(deps: CommandDeps, verb: "open" | "approve" | "reject" | "list") {
  return cliCommand({
    summary: "Record local operator recovery decisions only. No execution, review or ship grants.",
    options: {
      json: JSON_OPTION,
      id: { type: "string", description: "Decision ID for answers" },
      incident: { type: "string", description: "Incident key" },
      action: { type: "string", description: "resume-cutover or rollback" },
      head: { type: "string", description: "Full lowercase Git SHA" },
      expires: { type: "string", description: "Expiry in Unix milliseconds, within 24 hours" },
    },
    run({ options: o }, ctx) {
      return guard("captain maintenance decision", o.json, async () => {
        if (verb === "list") {
          const rows = deps.store.decisions(deps.now());
          return {
            exitCode: 0,
            stdout: (o.json ? JSON.stringify(rows) : rows.map(decisionLine).join("\n")) + "\n",
          };
        }
        if (ctx.threadId !== undefined)
          refuseWith("Operator only", "use the operator CLI or banner");
        const parsed = recoveryScope.safeParse({
          incident: o.incident,
          action: o.action,
          head: o.head,
          expiresAt: Number(o.expires),
        });
        if (!parsed.success)
          refuseWith(
            "Invalid recovery scope",
            "supply --incident KEY --action resume-cutover|rollback --head SHA40 --expires UNIX_MS",
          );
        const id = verb === "open" ? randomUUID() : o.id;
        if (!id) refuseWith("Missing decision ID", "pass --id");
        const state = verb === "open" ? "open" : verb === "approve" ? "approved" : "rejected";
        recordRecovery(deps, { ...parsed.data, id, answer: state }, userInfo().username);
        const row = { ...parsed.data, id, state } as const;
        return { exitCode: 0, stdout: (o.json ? JSON.stringify(row) : decisionLine(row)) + "\n" };
      });
    },
  });
}

export function maintenanceCommand(deps: CommandDeps, action: "on" | "off" | "status") {
  return cliCommand({
    summary: "Show or change maintenance for all Captains on this server",
    options: {
      json: JSON_OPTION,
      reason: { type: "string", description: "Why maintenance changed" },
    },
    run(input, ctx) {
      return guard("captain maintenance", input.options.json, async () => {
        if (action !== "status") {
          const cutover = deps.store.cutover;
          const state = cutover.state();
          if (cutover.busy() || (action === "off" && incomplete(state, deps.tasksMode)))
            refuseWith("migration incomplete", "finish migration and reload the selected mode");
          deps.store.setMaintenance(
            action === "on",
            ctx.threadId ?? userInfo().username,
            deps.now(),
            input.options.reason ?? null,
          );
          deps.bb.rpc.experimental_invalidate([CAPTAINS_TAG]);
          if (action === "off") deps.wakeCheck();
        }
        const state = maintenanceStatus(deps);
        const line = [
          "Maintenance",
          state.enabled ? "on" : "off",
          state.actor,
          state.at === null ? null : new Date(state.at).toISOString(),
          state.reason,
          "\nBlocked: " + state.blocked,
          "\nRecovery: " + state.stage,
          "\nRollback: " + state.rollback,
          state.warning,
          "\n" + state.operator,
          ...state.decisions.map((d) => "\n" + decisionLine(d)),
        ]
          .filter(Boolean)
          .join("  ");
        return { exitCode: 0, stdout: (input.options.json ? JSON.stringify(state) : line) + "\n" };
      });
    },
  });
}

export function dropCommentCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Stop retrying an exhausted task comment, preserving the answer and its wake",
    positionals: [{ name: "id", required: true, description: "Ask id from bb captain status" }],
    options: { json: JSON_OPTION },
    run(input, ctx) {
      const id = input.positionals.id;
      const ask = deps.store.ask(id);
      if (!ask || (ctx.threadId !== undefined && ctx.threadId !== ask.captainId))
        refuseWith(
          "Only the owning Captain or the operator can drop this comment",
          "check the ask id in bb captain status",
        );
      if (deps.store.native && deps.store.ownsAnswer(id))
        refuseWith(
          "The answer comment has already passed to the write journal",
          "check delivery before retrying",
        );
      if (!deps.store.heldComments().some((c) => c.id === id && c.attempts >= ANSWER_MAX_ATTEMPTS))
        refuseWith("No exhausted comment for " + id, "check bb captain status");
      deps.store.finishComment(id);
      return {
        exitCode: 0,
        stdout: input.options.json
          ? JSON.stringify({ ok: true, id, state: "comment-dropped" }) + "\n"
          : id + "  comment dropped. Recorded answer and wake unchanged.\n",
      };
    },
  });
}
