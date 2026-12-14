import { refuseWith } from "../output.ts";
import type { Database } from "./migrations.ts";

export const OWNER_TABLES = [
  "captain_repos",
  "crew_roles",
  "asks",
  "notes",
  "last_seen",
  "crew_rules",
  "fallbacks",
  "served_instructions",
  "routines",
  "task_owners",
  "issue_threads",
  "crew_reports",
  "pending_adoptions",
  "write_intents",
  "captain_comments",
] as const;

type Forward = { from: string; id: string; before: string[]; copy?: string };

type Move = { source: string; successor: string; settings: string; message: string | null };

export function switchTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS model_moves (
 source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT)`);
  const find = db.prepare<[string, string], Move>(
    "SELECT * FROM model_moves WHERE source=? OR successor=?",
  );
  db.exec(`CREATE TABLE IF NOT EXISTS model_move_steps (
    source TEXT NOT NULL REFERENCES model_moves(source) ON DELETE CASCADE,
    step TEXT NOT NULL, PRIMARY KEY(source,step))`);
  const modelMove = (id: string) => find.get(id, id) ?? null;
  // Delivery survives a restart without keeping the successor's commands locked.
  db.exec(`CREATE TABLE IF NOT EXISTS model_deliveries (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT NOT NULL)`);
  const delivery = db.prepare<[string, string], Move & { message: string }>(
    "SELECT * FROM model_deliveries WHERE source=? OR successor=?",
  );
  const pendingDelivery = (id: string) => delivery.get(id, id) ?? null;
  const held = db.prepare<[string, string, string]>(
    "SELECT 1 FROM model_moves WHERE source=? OR successor=? UNION ALL SELECT 1 FROM model_deliveries WHERE successor=? LIMIT 1",
  );
  const moving = new Set<string>();
  const activity = new Map<string, number>();
  const isMoving = (id: string) => moving.has(id) || modelMove(id) !== null;
  function requireAvailable(id: string) {
    if (isMoving(id)) refuseWith("Captain is moving; retry", "wait for switch-model to finish");
  }
  return {
    modelMove,
    activityIds: () => [...activity.keys(), ...moving],
    pendingDelivery,
    holdsDispatch(id: string) {
      return Boolean(held.get(id, id, id));
    },
    replaceDelivery(source: string, message: string) {
      db.prepare("UPDATE model_deliveries SET message=? WHERE source=?").run(message, source);
    },
    delivered(source: string) {
      db.prepare("DELETE FROM model_deliveries WHERE source=?").run(source);
    },
    isMoving,
    requireAvailable,
    // Take a shared lease synchronously before any operation that can write or wake.
    async withActivity<T>(id: string, work: () => Promise<T>): Promise<T> {
      requireAvailable(id);
      if (!db.prepare("SELECT 1 FROM captains WHERE thread_id=?").get(id))
        refuseWith("Captain changed; retry", "resolve the current Captain");
      activity.set(id, (activity.get(id) ?? 0) + 1);
      try {
        return await work();
      } finally {
        const count = (activity.get(id) ?? 1) - 1;
        if (count) activity.set(id, count);
        else activity.delete(id);
      }
    },
    async withMaintenance<T>(id: string, work: () => Promise<T>): Promise<T> {
      if (
        activity.has(id) ||
        db
          .prepare("SELECT 1 FROM write_intents WHERE captain_id=? AND status='pending' LIMIT 1")
          .get(id) ||
        db
          .prepare(
            "SELECT 1 FROM crew_reports WHERE captain_id=? AND delivery_state='pending' LIMIT 1",
          )
          .get(id)
      )
        throw new Error("Captain activity or report in flight. Wait for delivery and retry");
      moving.add(id);
      try {
        return await work();
      } finally {
        moving.delete(id);
      }
    },
    moveStep(source: string, step: string) {
      return Boolean(
        db.prepare("SELECT 1 FROM model_move_steps WHERE source=? AND step=?").get(source, step),
      );
    },
    markMoveStep(source: string, step: string) {
      db.prepare("INSERT OR IGNORE INTO model_move_steps VALUES(?,?)").run(source, step);
    },
    startMove(source: string, successor: string, settings: string, enabled: string[]) {
      db.transaction(() => {
        db.prepare("INSERT INTO model_moves(source,successor,settings) VALUES(?,?,?)").run(
          source,
          successor,
          settings,
        );
        for (const id of enabled)
          db.prepare("INSERT INTO model_move_steps VALUES(?,?)").run(source, "resume:" + id);
      })();
    },
    forwarding(source: string): Forward | null {
      const row = db
        .prepare<[string], { step: string }>(
          "SELECT step FROM model_move_steps WHERE source=? AND step GLOB 'forward:*'",
        )
        .get(source);
      return row ? JSON.parse(row.step.slice("forward:".length)) : null;
    },
    recordForward(source: string, entry: Forward | null) {
      db.transaction(() => {
        db.prepare("DELETE FROM model_move_steps WHERE source=? AND step GLOB 'forward:*'").run(
          source,
        );
        if (entry)
          db.prepare("INSERT INTO model_move_steps VALUES(?,?)").run(
            source,
            "forward:" + JSON.stringify(entry),
          );
      })();
    },
    mutedChildren(source: string) {
      return db
        .prepare<[string], { id: string }>(
          "SELECT substr(step,6) AS id FROM model_move_steps WHERE source=? AND step GLOB 'auto:*'",
        )
        .all(source)
        .map((row) => row.id);
    },
    clearMutedChild(source: string, child: string) {
      db.prepare("DELETE FROM model_move_steps WHERE source=? AND step=?").run(
        source,
        "auto:" + child,
      );
    },
    heldMessage(source: string) {
      return db
        .prepare<[string], { id: string }>(
          "SELECT substr(step,6) AS id FROM model_move_steps WHERE source=? AND step GLOB 'held:*'",
        )
        .get(source)?.id;
    },
    recordHeld(source: string, id: string) {
      db.transaction(() => {
        db.prepare("DELETE FROM model_move_steps WHERE source=? AND step GLOB 'held:*'").run(
          source,
        );
        db.prepare("INSERT INTO model_move_steps VALUES(?,?)").run(source, "held:" + id);
      })();
    },
    // A null message reverses the same ownership transaction during abort.
    bindMove(source: string, successor: string, message: string | null, drive: string) {
      const journal = message === null ? successor : source;
      db.transaction(() => {
        db.exec("PRAGMA defer_foreign_keys = ON");
        if (
          db
            .prepare("UPDATE captains SET thread_id=? WHERE thread_id=? AND archived_at IS NULL")
            .run(successor, source).changes !== 1
        )
          throw new Error("Captain changed during switch");
        for (const table of OWNER_TABLES)
          db.prepare(`UPDATE ${table} SET captain_id=? WHERE captain_id=?`).run(successor, source);
        for (const table of ["captain_icons", "served_instructions"])
          db.prepare(`UPDATE ${table} SET thread_id=? WHERE thread_id=?`).run(successor, source);
        // Running crew get the new Drive path through the normal instruction diff.
        db.prepare(
          "UPDATE served_instructions SET spec=json_set(spec, '$.drive', ?) WHERE captain_id=? AND json_valid(spec)",
        ).run(drive, successor);
        // Timeline sequence numbers are local to the predecessor. Use the task fallback.
        for (const table of ["asks", "notes"]) {
          if (message !== null) {
            db.prepare(
              `INSERT INTO model_move_steps SELECT ?, 'seq:${table}:' || json_array(id,message_seq) FROM ${table} WHERE captain_id=?`,
            ).run(journal, successor);
            db.prepare(`UPDATE ${table} SET message_seq=-1 WHERE captain_id=?`).run(successor);
          } else {
            const prefix = "seq:" + table + ":";
            db.prepare(`UPDATE ${table} SET message_seq=json_extract(saved,'$[1]') FROM
             (SELECT substr(step,?) AS saved FROM model_move_steps WHERE source=? AND step GLOB ?) WHERE captain_id=? AND id=json_extract(saved,'$[0]')`).run(
              prefix.length + 1,
              journal,
              prefix + "*",
              successor,
            );
          }
        }
        for (const prefix of ["health", "default-routine"]) {
          const before = `${prefix}:${source}:`;
          db.prepare(
            "UPDATE notices SET key=? || substr(key,length(?)+1) WHERE instr(key,?)=1",
          ).run(`${prefix}:${successor}:`, before, before);
        }
        if (
          db
            .prepare("UPDATE model_moves SET message=? WHERE source=? AND successor=?")
            .run(message, journal, message === null ? source : successor).changes !== 1
        )
          throw new Error("Missing model move");
      })();
    },
    finishMove(source: string, outcome: "commit" | "abort") {
      db.transaction(() => {
        // Older versions released before reparenting. Never resend on upgrade.
        if (outcome === "commit" && !this.moveStep(source, "sent")) {
          if (
            db
              .prepare(
                "INSERT INTO model_deliveries SELECT source,successor,settings,message FROM model_moves WHERE source=?",
              )
              .run(source).changes !== 1
          )
            throw new Error("Missing model move");
        }
        db.prepare("DELETE FROM model_move_steps WHERE source=?").run(source);
        db.prepare("DELETE FROM model_moves WHERE source=?").run(source);
      })();
    },
  };
}
