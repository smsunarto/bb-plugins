import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import { userInfo } from "node:os";
import { cliCommand } from "@get-bb/plugin-sdk";
import { CAPTAINS_TAG } from "../contract/rpc.ts";
import { JSON_OPTION, type CommandDeps } from "./commands/deps.ts";
import { guard, refuseWith } from "./output.ts";
import type { Database } from "./store/migrations.ts";

export type Policy = "allow" | "freeze" | "record";
export const maintenanceMessage = "Captain is in maintenance, retry after it ends";

export function maintenanceTables(db: Database) {
  // The trigger queues the comment in the same transaction as the answer.
  // The existing answer queue owns its wake, including dismissals without comments.
  const trigger = db
    .prepare<[], { sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='hold_answer_comment'",
    )
    .get();
  if (trigger && !trigger.sql.includes("NEW.linear_issue_id"))
    db.exec("DROP TRIGGER hold_answer_comment");
  db.exec(`CREATE TABLE IF NOT EXISTS captain_maintenance (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, actor TEXT, at INTEGER, reason TEXT);
 INSERT OR IGNORE INTO captain_maintenance(singleton,enabled) VALUES(1,0);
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
  const read = db.prepare<
    [],
    { enabled: number; actor: string | null; at: number | null; reason: string | null }
  >("SELECT enabled,actor,at,reason FROM captain_maintenance");
  const maintenance = () => {
    const row = read.get();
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
    guardedCount: () => active,
    requireNotArchiving,
    async withArchive<T>(id: string, work: () => Promise<T>) {
      requireNotArchiving(id);
      const pending = db
        .prepare<
          [string],
          { id: string }
        >(`SELECT id FROM asks WHERE captain_id=? AND answer IS NOT NULL
      AND (answer_delivered_at IS NULL OR id IN (SELECT id FROM held_answer_comments)) LIMIT 1`)
        .get(id);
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
      db
        .prepare(
          action === "pause"
            ? "INSERT OR IGNORE INTO held_routine_events VALUES(?,?)"
            : "INSERT OR REPLACE INTO held_routine_events VALUES(?,?)",
        )
        .run(id, action),
    duePauses: (id: string, at: number) =>
      db
        .prepare<[string, number], { routineId: string; attempts: number }>(
          "SELECT routine_id AS routineId,attempts FROM held_pauses WHERE captain_id=? AND retry_at<=?",
        )
        .all(id, at),
    retryPause: (id: string, routineId: string, at: number) =>
      db
        .prepare(
          "UPDATE held_pauses SET attempts=attempts+1,retry_at=? WHERE captain_id=? AND routine_id=?",
        )
        .run(at, id, routineId),
    finishPause: (id: string, routineId: string) =>
      db.prepare("DELETE FROM held_pauses WHERE captain_id=? AND routine_id=?").run(id, routineId),
    hasPauses: (id: string) =>
      Boolean(db.prepare("SELECT 1 FROM held_pauses WHERE captain_id=? LIMIT 1").get(id)),
    routineEvents: () =>
      db
        .prepare<[], { id: string; action: "pause" | "remove" }>(
          "SELECT id,action FROM held_routine_events",
        )
        .all(),
    clearRoutineEvent: (id: string, action: "pause" | "remove") =>
      db.prepare("DELETE FROM held_routine_events WHERE id=? AND action=?").run(id, action),
    holdsComment: (id: string) =>
      !!db.prepare("SELECT 1 FROM held_answer_comments WHERE id=?").get(id),
    heldComments: () =>
      db
        .prepare<[], { id: string; attempts: number }>(
          "SELECT id, COALESCE(attempts,0) attempts FROM held_answer_comments LEFT JOIN held_comment_failures USING(id)",
        )
        .all(),
    failComment: (id: string) =>
      db
        .prepare(
          "INSERT INTO held_comment_failures VALUES(?,1) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1",
        )
        .run(id),
    retryComment: (id: string) =>
      db.prepare("DELETE FROM held_comment_failures WHERE id=?").run(id).changes > 0,
    holdComment: (id: string) =>
      db.prepare("INSERT OR IGNORE INTO held_answer_comments VALUES(?)").run(id),
    finishComment: (id: string) =>
      db.prepare("DELETE FROM held_answer_comments WHERE id=?").run(id),
    setMaintenance(enabled: boolean, actor: string, at: number, reason: string | null) {
      if (enabled && active)
        refuseWith("Captain work is in flight", "retry maintenance on after it settles");
      db.prepare("UPDATE captain_maintenance SET enabled=?, actor=?, at=?, reason=?").run(
        Number(enabled),
        actor,
        at,
        reason,
      );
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
          if (
            cutover.busy() ||
            (action === "off" &&
              (["applying", "reverting"].includes(state.phase) ||
                (state.phase === "applied" && state.tasksMode === "v1") ||
                (state.phase !== "initial" && state.tasksMode !== deps.tasksMode)))
          )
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
        const state = deps.store.maintenance();
        const line = [
          "Maintenance",
          state.enabled ? "on" : "off",
          state.actor,
          state.at === null ? null : new Date(state.at).toISOString(),
          state.reason,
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
