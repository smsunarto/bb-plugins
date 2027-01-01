import { sqlOps, type Database } from "./sql.ts";
import { Refusal, refuseWith } from "../output.ts";
import { START_EXPIRY_MS } from "./starts.ts";

type Forward = { from: string; id: string; before: string[]; copy?: string };
type Move = { source: string; successor: string; settings: string; message: string | null };

function moveJournalTables(db: Database, { run, get, all, owner }: ReturnType<typeof sqlOps>) {
  const moveStep = (source: string, step: string) =>
    Boolean(get("SELECT 1 FROM model_move_steps WHERE source=? AND step=?", [source, step]));
  const replacePrefix = (source: string, prefix: string, value: string | null) => {
    db.transaction(() => {
      run("DELETE FROM model_move_steps WHERE source=? AND step GLOB ?", [source, `${prefix}*`]);
      if (value !== null)
        run("INSERT INTO model_move_steps VALUES(?,?)", [source, `${prefix}${value}`]);
    })();
  };
  return {
    moveStep,
    predecessorIds: (id: string) =>
      all<{ former_id: string }>("SELECT former_id FROM captain_predecessors WHERE captain_id=?", [
        owner(id),
      ]).map((row) => row.former_id),
    markMoveStep: (source: string, step: string) => {
      run("INSERT OR IGNORE INTO model_move_steps VALUES(?,?)", [source, step]);
    },
    startMove(source: string, successor: string, settings: string, enabled: string[]) {
      db.transaction(() => {
        run("INSERT INTO model_moves(source,successor,settings) VALUES(?,?,?)", [
          source,
          successor,
          settings,
        ]);
        for (const id of enabled)
          run("INSERT INTO model_move_steps VALUES(?,?)", [source, `resume:${id}`]);
      })();
    },
    forwarding(source: string): Forward | null {
      const row = get<{ step: string }>(
        "SELECT step FROM model_move_steps WHERE source=? AND step GLOB 'forward:*'",
        [source],
      );
      return row ? JSON.parse(row.step.slice("forward:".length)) : null;
    },
    recordForward: (source: string, entry: Forward | null) =>
      replacePrefix(source, "forward:", entry ? JSON.stringify(entry) : null),
    // An abort can stop after restoring ownership, before it reports skipped schedules.
    abortWarnings: (source: string) =>
      all<{ warning: string }>(
        "SELECT substr(step,9) AS warning FROM model_move_steps WHERE source=? AND step GLOB 'warning:*'",
        [source],
      ).map((row) => row.warning),
    mutedChildren: (source: string) =>
      all<{ id: string }>(
        "SELECT substr(step,6) AS id FROM model_move_steps WHERE source=? AND step GLOB 'auto:*'",
        [source],
      ).map((row) => row.id),
    clearMutedChild: (source: string, child: string) => {
      run("DELETE FROM model_move_steps WHERE source=? AND step=?", [source, `auto:${child}`]);
    },
    heldMessage: (source: string) =>
      get<{ id: string }>(
        "SELECT substr(step,6) AS id FROM model_move_steps WHERE source=? AND step GLOB 'held:*'",
        [source],
      )?.id,
    recordHeld: (source: string, id: string) => replacePrefix(source, "held:", id),
    /**
     * Make `successor` the thread the Captain runs on. A null message is an abort,
     * which hands it back. `rehome` changes the project too, in the same transaction.
     */
    bindMove(
      source: string,
      successor: string,
      message: string | null,
      drive: string,
      rehome?: () => void,
    ) {
      const aborting = message === null;
      const journal = aborting ? successor : source;
      db.transaction(() => {
        const captain = owner(source);
        if (
          run(
            "UPDATE captains SET active_thread_id=? WHERE active_thread_id=? AND archived_at IS NULL",
            [successor, source],
          ).changes !== 1
        )
          throw new Error("Captain changed during switch");
        run(
          aborting
            ? "DELETE FROM captain_predecessors WHERE captain_id=? AND former_id=?"
            : "INSERT INTO captain_predecessors(captain_id,former_id) VALUES(?,?)",
          [captain, journal],
        );
        // A served record belongs to one session. The successor's first turn records its own, and
        // the source's stays for an abort, which drops what the successor recorded.
        if (aborting) run("DELETE FROM served_instructions WHERE thread_id=?", [source]);
        // Running crew get the new Drive path through the normal instruction diff.
        run(
          "UPDATE served_instructions SET spec=json_set(spec, '$.drive', ?) WHERE captain_id=? AND thread_id NOT IN (?,?) AND json_valid(spec)",
          [drive, captain, source, successor],
        );
        // Timeline sequence numbers are local to the predecessor. Use the task fallback.
        for (const table of ["asks", "notes"]) {
          const prefix = `seq:${table}:`;
          if (aborting)
            run(
              `UPDATE ${table} SET message_seq=json_extract(saved,'$[1]') FROM
               (SELECT substr(step,?) AS saved FROM model_move_steps WHERE source=? AND step GLOB ?) WHERE captain_id=? AND id=json_extract(saved,'$[0]')`,
              [prefix.length + 1, journal, `${prefix}*`, captain],
            );
          else {
            run(
              `INSERT INTO model_move_steps SELECT ?, '${prefix}' || json_array(id,message_seq) FROM ${table} WHERE captain_id=?`,
              [journal, captain],
            );
            run(`UPDATE ${table} SET message_seq=-1 WHERE captain_id=?`, [captain]);
          }
        }
        if (
          run("UPDATE model_moves SET message=? WHERE source=? AND successor=?", [
            message,
            journal,
            aborting ? source : successor,
          ]).changes !== 1
        )
          throw new Error("Missing model move");
        rehome?.();
      })();
    },
    finishMove(source: string, outcome: "commit" | "abort") {
      db.transaction(() => {
        // Older versions released before reparenting. Never resend on upgrade.
        if (
          outcome === "commit" &&
          !moveStep(source, "sent") &&
          run(
            "INSERT INTO model_deliveries SELECT source,successor,settings,message FROM model_moves WHERE source=?",
            [source],
          ).changes !== 1
        )
          throw new Error("Missing model move");
        // The archived source has no session left to tell of a change.
        if (outcome === "commit")
          run("DELETE FROM served_instructions WHERE thread_id=?", [source]);
        run("DELETE FROM model_move_steps WHERE source=?", [source]);
        run("DELETE FROM model_moves WHERE source=?", [source]);
      })();
    },
  };
}

export function switchTables(db: Database) {
  const ops = sqlOps(db);
  const { run, get, all, owner } = ops;
  const moveRow = <T>(table: string, id: string) =>
    get<T>(`SELECT * FROM ${table} WHERE source=? OR successor=?`, [id, id]) ?? null;
  const modelMove = (id: string) => moveRow<Move>("model_moves", id);
  const pendingDelivery = (id: string) =>
    moveRow<Move & { message: string }>("model_deliveries", id);
  const moving = new Set<string>();
  const activity = new Map<string, number>();
  /**
   * Count an operation that can write or wake until the returned function runs.
   * Taken before anything yields, so a move sees every one it must wait for.
   */
  const beginActivity = (id: string): (() => void) => {
    requireAvailable(id);
    if (!get("SELECT 1 FROM captains WHERE active_thread_id=?", [id]))
      refuseWith("Captain changed; retry", "resolve the current Captain");
    activity.set(id, (activity.get(id) ?? 0) + 1);
    return () => {
      const count = (activity.get(id) ?? 1) - 1;
      if (count) activity.set(id, count);
      else activity.delete(id);
    };
  };
  const maintenanceBlockers = (id: string, now: number) => {
    const captain = owner(id);
    const counts = get<{ write_intents: number; crew_reports: number }>(
      `SELECT
      (SELECT COUNT(*) FROM write_intents WHERE captain_id=? AND status='pending') AS write_intents,
      (SELECT COUNT(*) FROM crew_reports WHERE captain_id=? AND delivery_state='pending') AS crew_reports`,
      [captain, captain],
    )!;
    const starts = all<{ role: string; key: string }>(
      // One that failed or ran out waits only for its wake, which goes to the successor.
      "SELECT role, linear_issue_key AS key FROM crew_starts WHERE captain_id=? AND failure IS NULL AND started_at>?",
      [captain, now - START_EXPIRY_MS],
    );
    return [
      ...Object.entries({ activity: activity.get(id) ?? 0, ...counts })
        .filter(([, count]) => count > 0)
        .map(([key, count]) => ({
          reason: `Captain ${id} in flight: ${key}=${count}`,
          fix: "Wait for delivery and retry",
        })),
      ...starts.map(({ role, key }) => ({
        reason: `bb has not said yet whether it started the ${role} thread for ${key}`,
        fix: "Retry once bb captain status no longer shows it as starting, in 10 minutes at most",
      })),
    ];
  };
  const isMoving = (id: string) => moving.has(id) || modelMove(id) !== null;
  const requireAvailable = (id: string) => {
    if (isMoving(id)) refuseWith("Captain is moving; retry", "wait for switch-model to finish");
  };
  return {
    modelMove,
    maintenanceBlockers,
    pendingDelivery,
    holdsDispatch: (id: string) =>
      Boolean(
        get(
          "SELECT 1 FROM model_moves WHERE source=? OR successor=? UNION ALL SELECT 1 FROM model_deliveries WHERE successor=? LIMIT 1",
          [id, id, id],
        ),
      ),
    replaceDelivery: (source: string, message: string) => {
      run("UPDATE model_deliveries SET message=? WHERE source=?", [message, source]);
    },
    delivered: (source: string) => {
      run("DELETE FROM model_deliveries WHERE source=?", [source]);
    },
    isMoving,
    requireAvailable,
    beginActivity,
    async withActivity<T>(id: string, work: () => Promise<T>): Promise<T> {
      const done = beginActivity(id);
      try {
        return await work();
      } finally {
        done();
      }
    },
    async withMaintenance<T>(id: string, now: number, work: () => Promise<T>): Promise<T> {
      const blockers = maintenanceBlockers(id, now);
      if (blockers.length) throw new Refusal(blockers);
      moving.add(id);
      try {
        return await work();
      } finally {
        moving.delete(id);
      }
    },
    ...moveJournalTables(db, ops),
  };
}
