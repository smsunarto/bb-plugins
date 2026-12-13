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
  db.exec(`CREATE TABLE IF NOT EXISTS captain_maintenance (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, actor TEXT, at INTEGER, reason TEXT);
 INSERT OR IGNORE INTO captain_maintenance(singleton,enabled) VALUES(1,0);
 CREATE TABLE IF NOT EXISTS held_routine_events (id TEXT PRIMARY KEY, action TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS held_answer_comments (id TEXT PRIMARY KEY);
 CREATE TRIGGER IF NOT EXISTS hold_answer_comment AFTER UPDATE OF answer ON asks
 WHEN OLD.answer IS NULL AND NEW.answer IS NOT NULL AND NEW.dismissed_at IS NULL
 AND NEW.task_key IS NOT NULL AND (SELECT enabled FROM captain_maintenance)=1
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
  let active = 0;
  return {
    maintenance,
    holdRoutineEvent: (id: string, action: "pause" | "remove") =>
      db.prepare("INSERT OR REPLACE INTO held_routine_events VALUES(?,?)").run(id, action),
    routineEvents: () =>
      db
        .prepare<[], { id: string; action: "pause" | "remove" }>(
          "SELECT id,action FROM held_routine_events",
        )
        .all(),
    clearRoutineEvent: (id: string) =>
      db.prepare("DELETE FROM held_routine_events WHERE id=?").run(id),
    heldComments: () => db.prepare<[], { id: string }>("SELECT id FROM held_answer_comments").all(),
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
